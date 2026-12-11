/**
 * 测试运行器：为 `node --test` 补充整体时限与并发上限，并在机器过载时中止。
 *
 * `node --test` 的默认并发度是“核数 - 1”，每个测试文件各起一个子进程。全量 113 个文件会占满所有核心，内存占用随之增加，短时间内即可导致机器过热。本脚本显式限制并发，并在 CPU 长时间占满时熔断。
 *
 * 环境变量：
 * - CAPITALIST_TEST_CONCURRENCY：同时运行的测试文件数，默认 2，上限 4。
 * - CAPITALIST_TEST_TIMEOUT_MS：整体时限，默认 180 秒。
 * - CAPITALIST_TEST_SILENCE_MS：连续无输出的判定时长，默认 60 秒。
 * - CAPITALIST_TEST_FORCE：设为 1 时跳过启动前的负载检查。
 * - CAPITALIST_TEST_LOAD_LIMIT：运行中允许的 CPU 占用比例，默认 0.9；设为 1 关闭熔断。
 * - CAPITALIST_TEST_IGNORE_BASELINE：设为 1 时全量运行也按原始退出码判定，不读既有失败基线。
 *
 * 全量运行（不给目标）默认读 `test/baseline.failing.json`：基线内的既有失败不判红，
 * 基线之外新增的失败仍按失败处理。局部运行不读基线——指定目标即为验证这些文件。
 *
 * 用法：`node scripts/run-tests.mjs <测试文件…>` 只运行指定文件，不给参数时运行 `test/` 下全部。
 * 子进程放在独立进程组里启动，超时或中断时整组结束：只结束 `node --test` 自身会留下其拉起的
 * 测试子进程，实测会出现占满一核且永不退出的孤儿进程。
 *
 * CI 上跳过负载检查与 CPU 熔断：构建机本身独占机器、全速运行测试，占用高属正常。
 */

import {spawn, spawnSync} from "node:child_process";
import {existsSync, readFileSync, readdirSync, statSync} from "node:fs";
import {availableParallelism, cpus, loadavg} from "node:os";
import {join, resolve} from "node:path";
import {baselineKeys, classifyFailures, parseTapFailures} from "./tap-baseline.mjs";

const TEST_DIR = "test";
/** 包根：脚本要求在包根运行，TAP 里的绝对路径据此换算成相对路径。 */
const PKG_ROOT = process.cwd();
const PER_TEST_TIMEOUT_MS = 30_000;
const TOTAL_TIMEOUT_MS = Number(process.env.CAPITALIST_TEST_TIMEOUT_MS ?? 180_000);
/**
 * 连续无输出达到判定时长即视为挂起。
 *
 * 挂起时不产生任何 TAP 输出；若依赖整体时限来发现，则为时已晚：挂起期间测试进程一直占满一核。
 */
const SILENCE_TIMEOUT_MS = Number(process.env.CAPITALIST_TEST_SILENCE_MS ?? 60_000);

const CPUS = Math.max(1, availableParallelism());
/** 构建机上占用高属正常，负载判定与熔断在此关闭。 */
const CI = Boolean(process.env.CI);
/** 上限取 4：更高则接近“核数 - 1”，失去限制意义。 */
const MAX_CONCURRENCY = 4;
const DEFAULT_CONCURRENCY = Math.min(2, Math.max(1, CPUS - 1));

/** 启动前允许的负载：超过一倍核数说明机器已被其他任务占满。 */
const LOAD_IDLE_RATIO = 1;
/** 运行中允许的 CPU 占用比例，超过即视为失控。 */
const CPU_TRIP_RATIO = Number(process.env.CAPITALIST_TEST_LOAD_LIMIT ?? 0.9);
/** 连续采样达到此次数才熔断，避免瞬时抖动造成误判。 */
const CPU_TRIP_SAMPLES = 3;
const CPU_SAMPLE_MS = 2_000;

/**
 * 待运行的测试文件。命令行指定目标时只运行这些文件，否则取 `test/` 下全部 `*.test.js`。
 *
 * 目标可以是文件，也可以是目录；相对路径按包根解析。指定的目标不存在时直接退出，
 * 不静默回落为全量——否则会将局部验证变为全量运行。
 */
function resolveTargets(argv) {
  const wanted = argv.filter((a) => a && a !== "--");
  if (wanted.length === 0) {
    return readdirSync(TEST_DIR)
      .filter((f) => f.endsWith(".test.js"))
      .sort()
      .map((f) => join(TEST_DIR, f));
  }
  const out = [];
  for (const raw of wanted) {
    const abs = resolve(raw);
    if (!existsSync(abs)) {
      console.error(`[test] 找不到测试目标：${raw}`);
      process.exit(2);
    }
    if (statSync(abs).isDirectory()) {
      out.push(...readdirSync(abs).filter((f) => f.endsWith(".test.js")).sort().map((f) => join(abs, f)));
    } else {
      out.push(abs);
    }
  }
  return out;
}

const explicitTargets = process.argv.slice(2).filter((a) => a && a !== "--");
const FULL_RUN = explicitTargets.length === 0;
const IGNORE_BASELINE = process.env.CAPITALIST_TEST_IGNORE_BASELINE === "1";
const files = resolveTargets(explicitTargets);

if (files.length === 0) {
  console.error(`[test] ${TEST_DIR}/ 下没有 *.test.js，请在包根目录运行`);
  process.exit(1);
}

/** CPU 时间累计值，两次采样求差得到区间占用率。 */
function cpuSnapshot() {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return {idle, total};
}

let baseline = cpuSnapshot();

/**
 * 自上次采样以来的 CPU 占用比例。
 *
 * 用 `os.cpus()` 的累计时间求差，不使用 `loadavg()`：后者是分钟级均值，
 * 测试仅运行几十秒，待均值上升时熔断已为时过晚。
 */
function cpuRatio() {
  const now = cpuSnapshot();
  const dTotal = now.total - baseline.total;
  const dIdle = now.idle - baseline.idle;
  baseline = now;
  if (dTotal <= 0) return 0;
  return 1 - dIdle / dTotal;
}

/** 负载倍数；无法读取负载（Windows）时返回 0，等价于不做负载判定。 */
function loadRatio() {
  const one = loadavg()[0];
  return one > 0 ? one / CPUS : 0;
}

function overloadHint() {
  return `降低并发：CAPITALIST_TEST_CONCURRENCY=1 npm test；或先结束占用 CPU 的任务。`;
}

function resolveConcurrency() {
  const raw = String(process.env.CAPITALIST_TEST_CONCURRENCY ?? "").trim();
  if (!raw) return DEFAULT_CONCURRENCY;
  const wanted = Number(raw);
  if (!Number.isInteger(wanted) || wanted < 1) {
    console.error(`[test] CAPITALIST_TEST_CONCURRENCY 必须是正整数：${raw}`);
    process.exit(2);
  }
  if (wanted > MAX_CONCURRENCY) {
    console.error(
      `[test] 并发 ${wanted} 超过上限 ${MAX_CONCURRENCY}，已拒绝启动：` +
      `将 CAPITALIST_TEST_CONCURRENCY 调至 ${MAX_CONCURRENCY} 以内后重试`,
    );
    process.exit(2);
  }
  return wanted;
}

function assertMachineFree() {
  if (CI || process.env.CAPITALIST_TEST_FORCE === "1") return;
  const ratio = loadRatio();
  if (ratio <= LOAD_IDLE_RATIO) return;
  console.error(
    `[test] 当前负载为核数的 ${ratio.toFixed(2)} 倍，超过 ${LOAD_IDLE_RATIO} 倍上限，已拒绝启动：` +
    `先结束占用 CPU 的任务再运行；确需此时运行，设 CAPITALIST_TEST_FORCE=1`,
  );
  process.exit(3);
}

const concurrency = resolveConcurrency();
assertMachineFree();

console.log(
  `[test] ${files.length} 个测试文件，并发 ${concurrency}/${CPUS} 核，` +
  `单测试上限 ${PER_TEST_TIMEOUT_MS / 1000}s，整体上限 ${Math.round(TOTAL_TIMEOUT_MS / 1000)}s`,
);

/** 中止原因：`timeout` / `silence` / `overload` / `signal`；空串表示正常结束。 */
let killedBy = "";

const child = spawn(
  process.execPath,
  [
    "--test",
    "--test-force-exit",
    `--test-timeout=${PER_TEST_TIMEOUT_MS}`,
    `--test-concurrency=${concurrency}`,
    ...files,
  ],
  {
    // stdin 交由测试进程；stdout 与 stderr 各转发一份，无输出判定据此观察进程是否仍有活动。
    stdio: ["inherit", "pipe", "pipe"],
    // 独立进程组：超时或中断时按组结束，子进程不会留在后台继续运行。
    detached: true,
    windowsHide: true,
  },
);

/**
 * 结束整个进程组。
 *
 * `node --test` 会为每个测试文件再启动一层子进程；只结束其自身时，这层子进程会留在后台，
 * 实测将变成占满一核、永不退出的孤儿进程。
 */
function killGroup(sig) {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    // Windows 没有进程组信号，按进程树结束；控制台程序不接收 SIGTERM，直接强制结束。
    try {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {windowsHide: true, timeout: 8_000});
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // 已退出
      }
    }
    return;
  }
  try {
    process.kill(-pid, sig);
  } catch {
    // 进程组已解散或子进程刚退出，退回单进程。
    try {
      child.kill(sig);
    } catch {
      // 已退出
    }
  }
}

let lastOutput = Date.now();
const relay = (source, target, onChunk) => {
  source?.on("data", (chunk) => {
    lastOutput = Date.now();
    onChunk?.(chunk);
    target.write(chunk);
  });
};

/** 留存 stdout 的 TAP 原文，用于对照失败基线；输出超过 64MB 上限即放弃留存，按无法对照处理。 */
const TAP_KEEP_BYTES = 64 * 1024 * 1024;
const tapChunks = [];
let tapBytes = 0;
let tapOverflow = false;
relay(child.stdout, process.stdout, (chunk) => {
  if (tapOverflow) return;
  tapBytes += chunk.length;
  if (tapBytes > TAP_KEEP_BYTES) {
    tapOverflow = true;
    tapChunks.length = 0;
    return;
  }
  tapChunks.push(chunk);
});
relay(child.stderr, process.stderr);

const timeoutTimer = setTimeout(() => {
  killedBy = "timeout";
  killGroup("SIGTERM");
  setTimeout(() => killGroup("SIGKILL"), 5_000).unref();
}, TOTAL_TIMEOUT_MS);
timeoutTimer.unref();

/* 运行中熔断：连续多次采样超过占用上限即中止，不待机器过热降频。 */
let hot = 0;
const loadGuard = CI
  ? null
  : setInterval(() => {
    if (cpuRatio() <= CPU_TRIP_RATIO) {
      hot = 0;
      return;
    }
    hot += 1;
    if (hot < CPU_TRIP_SAMPLES) return;
    clearInterval(loadGuard);
    killedBy = "overload";
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), 5_000).unref();
  }, CPU_SAMPLE_MS);
loadGuard?.unref();

/*
 * 无输出判定：挂起的进程不写任何 TAP 输出，依赖整体时限发现将拖延数分钟，
 * 挂起期间测试进程一直占满一核。CI 上机器慢，编译期间可能长时间没有输出，故不启用。
 */
const silenceGuard = CI
  ? null
  : setInterval(() => {
    if (Date.now() - lastOutput < SILENCE_TIMEOUT_MS) return;
    clearInterval(silenceGuard);
    killedBy = "silence";
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), 5_000).unref();
  }, 5_000);
silenceGuard?.unref();

let settled = false;

/* 父进程先退出时（收到信号、发生异常），结束子进程组。 */
function cleanup() {
  clearInterval(loadGuard);
  clearInterval(silenceGuard);
  clearTimeout(timeoutTimer);
  if (!settled) killGroup("SIGKILL");
}

process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    killedBy = "signal";
    process.exit(130);
  });
}

child.on("error", (err) => {
  settled = true;
  console.error(`[test] 启动测试进程失败：${String(err?.message ?? err)}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  settled = true;
  clearInterval(loadGuard);
  clearInterval(silenceGuard);
  clearTimeout(timeoutTimer);

  if (killedBy === "timeout") {
    console.error(
      `\n[test] 整体超过 ${Math.round(TOTAL_TIMEOUT_MS / 1000)}s，已中止（signal=${signal ?? "?"}）。\n` +
      `[test] 放宽时限：CAPITALIST_TEST_TIMEOUT_MS=600000 npm test；缩小范围：单独运行相关文件。`,
    );
    process.exit(124);
  }
  if (killedBy === "silence") {
    console.error(
      `\n[test] 连续 ${Math.round(SILENCE_TIMEOUT_MS / 1000)}s 没有输出，判定为挂起，已结束测试进程组。\n` +
      `[test] 先单独运行可疑文件定位；环境确实慢时调大 CAPITALIST_TEST_SILENCE_MS。`,
    );
    process.exit(126);
  }
  if (killedBy === "overload") {
    console.error(
      `\n[test] CPU 占用连续超过 ${Math.round(CPU_TRIP_RATIO * 100)}%，已熔断（signal=${signal ?? "?"}）。\n` +
      `[test] ${overloadHint()}`,
    );
    process.exit(125);
  }
  if (killedBy === "signal") process.exit(130);
  const raw = code ?? 1;
  if (raw === 0 || !FULL_RUN || IGNORE_BASELINE) process.exit(raw);
  process.exit(judgeAgainstBaseline());
});

const BASELINE_FILE = join(TEST_DIR, "baseline.failing.json");

/**
 * 全量运行失败时对照既有失败基线。
 *
 * 基线内的失败不判红，属于已登记的债务，每修复一条即减少一条；基线之外出现的新失败一律判红。
 * 基线也可以收紧：本次通过、基线中仍保留的，提示移除。
 */
function judgeAgainstBaseline() {
  if (tapOverflow) {
    console.error("[test] TAP 输出超过留存上限，无法对照既有失败基线，按原始退出码判红。");
    return 1;
  }
  if (!existsSync(BASELINE_FILE)) {
    console.error(`[test] 缺少 ${BASELINE_FILE}，按原始退出码判红；先用 collect-test-baseline.mjs 采集一次。`);
    return 1;
  }
  const baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
  const known = baselineKeys(baseline);
  const failures = parseTapFailures(Buffer.concat(tapChunks).toString("utf8"), PKG_ROOT);
  const {fresh, fixed} = classifyFailures(failures, known);

  if (fresh.length > 0) {
    console.error(`\n[test] 新增失败 ${fresh.length} 项（基线之外，必须当场修复或说明原因）：`);
    for (const f of fresh.slice(0, 30)) console.error(`  ${f.file}：${f.name}`);
    if (fresh.length > 30) console.error(`  …… 另有 ${fresh.length - 30} 项`);
    console.error(`[test] 基线在 ${BASELINE_FILE}；确属既有问题才登记，不要为使流水线通过而放宽基线。`);
    return 1;
  }

  console.log(`\n[test] 失败 ${failures.length} 项均在基线内（共登记 ${known.size} 项），按既有债务放行。`);
  if (fixed.length > 0) {
    console.log(`[test] 其中 ${fixed.length} 项本次已通过，建议收紧基线：node scripts/collect-test-baseline.mjs --check`);
  }
  return 0;
}
