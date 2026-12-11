/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 并发上限端到端核对：并行度 1、四张就绪单。
 *
 * 判据（该派单验收）：
 *   1. 启动记录（events.jsonl 的 worker_start）中任一时刻运行中的业务进程数为 1；
 *   2. 连续两次 worker_start 之间，能查到前一个进程的退出或让位记录（dispatch_reaped / dispatch_preempted）。
 *
 * 使用真实监工进程与真实子进程，不用 fillSlots 单测替身：上一张进程没退出时监工不得再拉起下一张。
 */

const test = require("node:test");
const assert = require("node:assert");
const {chmodSync, existsSync, mkdtempSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {spawn} = require("node:child_process");

const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const CLI = join(__dirname, "..", "dist", "api", "cli", "CliEntry.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-slots-e2e-"));
  const fakeLog = join(base, "fake.log");
  const fake = join(base, "fake-worker.js");
  /* 每个工作进程活 1.2 秒；退出码 0 且无产出会被判失败，重派窗口设得足够长以只观察首轮。 */
  writeFileSync(
    fake,
    `#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(${JSON.stringify(fakeLog)}, "START " + Date.now() + " " + process.pid + "\\n");
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(fakeLog)}, "END " + Date.now() + " " + process.pid + "\\n");
  process.exit(0);
}, 1200);
`,
  );
  chmodSync(fake, 0o755);
  return {base, fake, fakeLog};
}

function append(base, id) {
  DispatchWriteModel.of().appendDispatch(base, {
    id,
    at: new Date().toISOString(),
    stage: "S0",
    action: `做点事 ${id}`,
    shard: "",
    status: "open",
  });
}

test("并行度 1：四张就绪单逐张启动，两次启动之间必有退出记录", async (t) => {
  const {base, fake, fakeLog} = sandbox();
  const env = {
    ...process.env,
    CAPITALIST_WORKER_BIN: fake,
    /* 失败重派退避拉长，避免同一张单在观察窗口内二次启动干扰计数。 */
    CAPITALIST_RETRY_BASE_MS: "600000",
  };
  /* 工作进程身份继承会让命令层拒绝 supervise；测试测的是监工本身，先剥干净。 */
  delete env.CAPITALIST_WORKER_ID;
  delete env.CAPITALIST_DISPATCH_ID;

  /* 监工每拍约 2 秒拉起一张；留足拍数，由测试在四张均结束后主动停止。 */
  const child = spawn(
    process.execPath,
    [CLI, "supervise", "并发上限核对", "--policy", "minimal", "--workers", "1", "--tick", "1", "--max-ticks", "30", "--no-board"],
    {cwd: base, env, stdio: ["ignore", "pipe", "pipe"]},
  );
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const settled = new Promise((resolve) => child.once("exit", resolve));
  let watchdog;
  try {
    const deadline = Date.now() + 15_000;
    while (!existsSync(join(base, ".capitalist", "runtime", "state.json")) && Date.now() < deadline) await sleep(50);
    assert.ok(existsSync(join(base, ".capitalist", "runtime", "state.json")), "监工应当建好任务根");

    for (const id of ["D-1", "D-2", "D-3", "D-4"]) append(base, id);

    /* 等四张都启动并各留下退出记录；监工本身不必跑满拍数。 */
    const observeDeadline = Date.now() + 20_000;
    let events = [];
    for (; ;) {
      events = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(base));
      const starts = events.filter((e) => e.event === "worker_start");
      const reaped = events.filter((e) => e.event === "dispatch_reaped");
      if (starts.length >= 4 && reaped.length >= 4) break;
      if (Date.now() > observeDeadline) break;
      await sleep(200);
    }
    watchdog = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.kill();
    await settled;
    clearTimeout(watchdog);

    events = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(base));
    const starts = events.filter((e) => e.event === "worker_start");
    const ends = events.filter((e) => e.event === "dispatch_reaped" || e.event === "dispatch_preempted");

    assert.ok(starts.length >= 4, `四张就绪单都应被启动，实际 ${starts.length} 次\n${out.slice(-2000)}`);
    assert.ok(existsSync(fakeLog), "假工作进程应当真的被执行");

    /*
     * 区间重叠检查：dispatch_reaped 记 worker id、dispatch_preempted 记 victim（也是 worker id）。
     * 每个启动区间截至自身的退出或让位记录；没有退出记录的区间延续至观察结束。
     */
    const endByWorker = new Map();
    for (const e of ends) {
      const who = String(e.worker ?? e.victim ?? "");
      const ts = Number(e.at_ts ?? Date.parse(String(e.at ?? "")) / 1000);
      if (who && Number.isFinite(ts)) endByWorker.set(who, ts);
    }
    const lastTs = Math.max(...events.map((e) => Number(e.at_ts ?? 0)).filter(Number.isFinite), 0);
    const spans = starts
      .map((e) => ({
        worker: String(e.worker ?? ""),
        dispatch: String(e.dispatch ?? ""),
        from: Number(e.at_ts ?? 0),
        to: endByWorker.get(String(e.worker ?? "")) ?? lastTs,
      }))
      .sort((a, b) => a.from - b.from);

    /* 逐段打印启动区间，供复核“任一时刻只有一个业务进程”。 */
    for (const s of spans) t.diagnostic(`start ${s.worker} ${s.dispatch} ${s.from.toFixed(3)} -> ${s.to.toFixed(3)}`);

    /* 任一时刻运行中的业务进程数为 1：任意两个启动区间不重叠。 */
    for (let i = 1; i < spans.length; i += 1) {
      const prev = spans[i - 1];
      const cur = spans[i];
      assert.ok(
        cur.from >= prev.to - 0.001,
        `启动 ${cur.worker}（${cur.dispatch}）时上一进程 ${prev.worker}（${prev.dispatch}）仍在运行：` +
        `${prev.from} -> ${prev.to}，下一次启动 ${cur.from}\n` +
        `starts=${JSON.stringify(starts.map((e) => ({
          at: e.at_ts,
          worker: e.worker,
          pid: e.pid,
          dispatch: e.dispatch
        })))}\n` +
        `ends=${JSON.stringify(ends.map((e) => ({
          at: e.at_ts,
          event: e.event,
          worker: e.worker,
          victim: e.victim,
          dispatch: e.dispatch
        })))}`,
      );
      /* 连续两次启动之间可查到前一进程的退出或让位记录。 */
      const hasExit = ends.some((e) => {
        const ts = Number(e.at_ts ?? 0);
        const who = String(e.worker ?? e.victim ?? "");
        return who === prev.worker && ts >= prev.from && ts <= cur.from;
      });
      assert.ok(hasExit, `连续两次启动之间缺少 ${prev.worker} 的退出或让位记录`);
    }
  } finally {
    clearTimeout(watchdog);
    try {
      child.kill();
    } catch {
      /* 已退出 */
    }
    await settled.catch(() => {
    });
  }
});
