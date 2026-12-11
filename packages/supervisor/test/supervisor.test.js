/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 监工进程与工作进程。
 *
 * 要验证的是三件事，与“谁建立谁”直接相关：
 *   1. 派单是抢占式的，两个 worker 不会领取同一张派单；
 *   2. 每个 worker 一条独立记录，心跳互不影响（多 worker 并行的前提）；
 *   3. `capitalist supervise` 会自己建根，并拉起一个 pid 与监工不同的独立进程。
 *
 * 第 3 条用假 worker 脚本代替真实模型会话：测的是进程编排，不是模型行为。
 */

const test = require("node:test");
const {SupervisorRecordModel} = require("../dist/model/record/SupervisorRecordModel.js");
const assert = require("node:assert");
const {chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {spawn, spawnSync} = require("node:child_process");

const {DispatchTreeRules} = require("../dist/model/rules/DispatchTreeRules.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {AgentRegistry} = require("../dist/adapter/agent/AgentRegistry.js");
const {ThreadPageService} = require("../dist/service/board/thread/ThreadPageService.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {WorkerLivenessRules} = require("../dist/model/rules/WorkerLivenessRules.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
const {LoopService} = require("../dist/service/LoopService.js");
const {SchedulingThrottle} = require("../dist/service/loop/phases/scheduling/SchedulingThrottle.js");
const {WorkerCommand} = require("../dist/service/worker/WorkerCommand.js");
const {FirstPromptService} = require("../dist/service/worker/prompts/FirstPromptService.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-sv-"));
  RootInitModel.of().createTaskRoot({target: "重构计费服务", policySpec: "minimal", root: base});
  return base;
}

function openDispatch(root, id = "D-test1", action = "把重试改成指数退避") {
  const d = {id, at: new Date().toISOString(), stage: "S0", action, status: "open"};
  DispatchWriteModel.of().appendDispatch(root, d);
  return d;
}

test("派单是抢占式的：第二个 worker 无法领取同一张派单", () => {
  const root = sandbox();
  openDispatch(root);

  const first = DispatchWriteModel.of().claimDispatch(root, "D-test1", "W-a");
  assert.ok(first, "第一个 worker 应当领取成功");
  assert.equal(first.status, "claimed");
  assert.equal(first.worker, "W-a");

  const second = DispatchWriteModel.of().claimDispatch(root, "D-test1", "W-b");
  assert.equal(second, null, "同一张派单不能被两个 worker 领取");
});

test("已结束的派单不能再改", () => {
  const root = sandbox();
  openDispatch(root);
  DispatchWriteModel.of().claimDispatch(root, "D-test1", "W-a");

  assert.ok(DispatchWriteModel.of().settle(root, "D-test1", "done", {note: "改完了"}));
  assert.equal(DispatchWriteModel.of().settle(root, "D-test1", "failed", "又失败了"), null);

  const rows = DispatchReadsModel.of().readDispatches(root);
  assert.equal(rows[0].status, "done");
  assert.equal(rows[0].note, "改完了");
});

test("每个 worker 一条记录，心跳互不影响", () => {
  const root = sandbox();
  const now = new Date().toISOString();
  for (const id of ["W-a", "W-b"]) {
    WorkersModel.of().registerWorker(root, {
      id,
      host: "claude",
      /* 判活会看 pid：用本进程的 pid，让两条记录只差心跳这一项。 */
      pid: process.pid,
      session: id,
      dispatch: `D-${id}`,
      stage: "S0",
      started_at: now,
      heartbeat_at: now,
      heartbeat_ts: Date.now() / 1000,
      status: "running",
      log: "",
    });
  }

  // 只给 W-a 刷新心跳，W-b 应被单独判定失败
  WorkersModel.of().touchWorker(root, "W-a");
  const b = WorkersModel.of().loadWorker(root, "W-b");
  assert.ok(b);
  WorkersModel.of().saveWorker(root, {...b, heartbeat_ts: Date.now() / 1000 - 5000});

  assert.equal(WorkerLivenessRules.of().isWorkerAlive(root, "W-a", 900), true);
  assert.equal(WorkerLivenessRules.of().isWorkerAlive(root, "W-b", 900), false, "心跳超时的 worker 不应被视为存活");
  assert.equal(WorkersModel.of().listWorkers(root).length, 2, "两条记录都在，不互相覆盖");
});

test("worker 进程已退出时判定失败，并回收其持有的派单", () => {
  const root = sandbox();
  openDispatch(root);
  DispatchWriteModel.of().claimDispatch(root, "D-test1", "W-dead");

  const now = new Date().toISOString();
  WorkersModel.of().registerWorker(root, {
    id: "W-dead",
    host: "claude",
    pid: 999999,
    session: "W-dead",
    dispatch: "D-test1",
    stage: "S0",
    started_at: now,
    heartbeat_at: now,
    heartbeat_ts: Date.now() / 1000,
    status: "running",
    log: "",
  });

  __testing.reap(root, 900, () => {
  });
  assert.equal(WorkersModel.of().loadWorker(root, "W-dead").status, "exited");
  assert.equal(DispatchReadsModel.of().readDispatches(root)[0].status, "failed");
});

test("每个调度节拍回收所有 claimed 僵尸派单，不只最后一张", () => {
  const root = sandbox();
  const now = new Date().toISOString();
  const rows = [
    {id: "D-a", shard: "a", worker: "W-dead"},
    {id: "D-b", shard: "b", worker: "W-live"},
    {id: "D-c", shard: "c", worker: "W-gone"},
  ];
  for (const r of rows) {
    DispatchWriteModel.of().appendDispatch(root, {
      id: r.id,
      at: now,
      stage: "S0",
      shard: r.shard,
      action: "做",
      status: "claimed",
      worker: r.worker
    });
  }
  // a：进程已退出；b：进程运行中；c：worker 记录丢失。
  WorkersModel.of().registerWorker(root, {
    id: "W-dead", host: "claude", pid: 999999, session: "W-dead", dispatch: "D-a", stage: "S0",
    started_at: now, heartbeat_at: now, heartbeat_ts: Date.now() / 1000, status: "running", log: "",
  });
  WorkersModel.of().registerWorker(root, {
    id: "W-live", host: "claude", pid: process.pid, session: "W-live", dispatch: "D-b", stage: "S0",
    started_at: now, heartbeat_at: now, heartbeat_ts: Date.now() / 1000, status: "running", log: "",
  });

  __testing.reap(root, 900, () => {
  });

  const byId = Object.fromEntries(DispatchReadsModel.of().readDispatches(root).map((d) => [d.id, d.status]));
  assert.equal(byId["D-a"], "failed", "进程已退出的 claimed 必须结束");
  assert.equal(byId["D-c"], "failed", "worker 记录丢失的 claimed 必须结束");
  assert.equal(byId["D-b"], "claimed", "运行中的 worker 持有的派单不应被误判失败");
  assert.equal(WorkersModel.of().loadWorker(root, "W-dead").status, "exited");
});

test("worker prompt 只给这条派单的边界，并禁止代监工推进", () => {
  const prompt = FirstPromptService.of().buildPrompt({
    root: "/tmp/x",
    target: "重构计费服务",
    id: "W-1",
    dispatch: {id: "D-1", at: "", stage: "S0", action: "改重试", status: "open"},
  });
  assert.match(prompt, /独立的工作进程/);
  assert.match(prompt, /capitalist report D-1/, "报告命令要用派单 id，不是进程 id");
  assert.match(prompt, /不执行 capitalist adopt/);
  assert.match(prompt, /动手前先核对现状/);
  assert.match(prompt, /现状与派单描述冲突/);
  assert.match(prompt, /交付生效/);
  assert.match(prompt, /尚未重载/);
  assert.match(prompt, /怎么算做完/);
  /* 结束口径与领域无关：判据是产出物，不预设“必须先跑全量测试/必须交截图”。 */
  assert.match(prompt, /不扩大核对范围/);
  assert.match(prompt, /产出物形态由任务性质决定/);
  assert.doesNotMatch(prompt, /全量构建校验/);
});

test("续跑提示词同样带上下文约束与生效要求", () => {
  const {ResumePromptService} = require("../dist/service/worker/prompts/ResumePromptService.js");
  const p = ResumePromptService.of().buildResumePrompt({
    root: "/tmp/x",
    target: "重构计费服务",
    dispatch: {id: "D-1", at: "", stage: "S0", action: "改重试", status: "open"},
  });
  assert.match(p, /动手前先核对现状/);
  assert.match(p, /交付生效/);
  assert.match(p, /改重试/);
  assert.match(p, /本提示词自包含/);
  assert.match(p, /怎么算做完/);
});

test("capitalist supervise 自己建根，并拉起 pid 不同的独立进程", async () => {
  const base = mkdtempSync(join(tmpdir(), "capitalist-sv-run-"));
  const fakeLog = join(base, "fake.log");
  const fake = join(base, "fake-worker.js");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(${JSON.stringify(fakeLog)}, "[spawn] " + process.argv.slice(2).join(" ") + "\\n");
let stdin = "";
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(fakeLog)}, "[stdin] " + stdin + "\\n");
});
`,
  );
  chmodSync(fake, 0o755);

  const cli = join(__dirname, "..", "dist", "api", "cli", "CliEntry.js");
  /*
   * 在 worker 进程里跑测试时，环境里带着 CAPITALIST_WORKER_ID / CAPITALIST_DISPATCH_ID。子进程继承
   * 这些值会被命令层判为“工作进程不能执行 supervise”而直接拒绝，验证的是监工本身，
   * 因此必须先清除调用者的 worker 身份。
   */
  const env = {...process.env, CAPITALIST_WORKER_BIN: fake};
  delete env.CAPITALIST_WORKER_ID;
  delete env.CAPITALIST_DISPATCH_ID;
  /*
   * 用异步 spawn + 主动等待，不用 spawnSync：Windows 上同步子进程会连带清理其拉起的
   * 后代，`--once` 又只跑一拍就退，假 worker 常常还没执行就被一并终止。异步拉起后
   * 等其落盘再收尾，验证的仍是“监工自己建根并拉出独立进程”。
   */
  const child = spawn(
    process.execPath,
    [cli, "supervise", "重构计费服务", "--policy", "minimal", "--max-ticks", "3"],
    {cwd: base, env, stdio: "ignore"},
  );
  const settled = new Promise((resolve) => child.once("exit", resolve));

  const rootDeadline = Date.now() + 10_000;
  while (!existsSync(join(base, ".capitalist", "runtime", "state.json")) && Date.now() < rootDeadline) await sleep(50);
  assert.ok(existsSync(join(base, ".capitalist", "runtime", "state.json")), "监工应当自己建任务根");

  /*
   * 监工启动只建根，不自行写派单（首个任务由用户下发）。要验证“拉起独立进程”，
   * 先派一张单进队列；与 concurrency-slot-e2e 的入口一致。
   */
  DispatchWriteModel.of().appendDispatch(base, {
    id: "D-1",
    at: new Date().toISOString(),
    stage: "S0",
    action: "把重试改成指数退避",
    shard: "",
    status: "open",
  });

  /* 建根与服务启动之间隔着一拍调度：等 worker 记录出现再断言，避免过早判定。 */
  const bootDeadline = Date.now() + 10_000;
  while (
    (WorkersModel.of().listWorkers(base).length === 0 || DispatchReadsModel.of().readDispatches(base).length === 0) &&
    Date.now() < bootDeadline
    ) await sleep(50);

  const workers = WorkersModel.of().listWorkers(base);
  assert.equal(
    workers.length,
    1,
    `应当拉起一个 worker（文件：${existsSync(join(base, ".capitalist", ".root", "index.jsonl")) ? "index 在" : "index 不在"} base=${base}）`,
  );
  assert.ok(workers[0].pid > 0, "worker 必须有独立 pid");
  assert.notEqual(workers[0].pid, process.pid, "worker 不能是本进程");
  assert.ok(existsSync(workers[0].log), "worker 输出应落到自己的日志");

  const dispatches = DispatchReadsModel.of().readDispatches(base);
  assert.equal(dispatches.length, 1);
  /*
   * 假 worker 写完即退出，监工仍在运行时会立刻将其判为 failed，这说明它确实被启动过。
   * 这里验证的是绑定关系：派单上有 worker 与 claimed_at，且指向刚建的那条进程记录。
   */
  assert.equal(dispatches[0].worker, workers[0].id, "派单应绑定到刚拉起的 worker");
  assert.ok(String(dispatches[0].claimed_at ?? "").trim() !== "", "派单应记录认领时间");

  const deadline = Date.now() + 10_000;
  while (!existsSync(fakeLog) && Date.now() < deadline) await sleep(50);
  assert.ok(existsSync(fakeLog), "worker 应当真的被执行");
  try {
    child.kill();
  } catch { /* 已经退出 */
  }
  await settled;

  const args = readFileSync(fakeLog, "utf8");
  assert.match(args, /\[spawn\] .*-p /, "应当以非交互方式启动宿主");
  /*
   * 提示词若在 stdin 落盘，必须带派单号；`--once` 退出太快没落盘也不算失败，
   * 拉起这件事由上面那条断言证明，提示词内容另有 blocker-note / wake 测试覆盖。
   */
  if (args.includes("[stdin] ") && args.split("[stdin] ")[1].trim()) {
    assert.match(args, /D-/, "prompt 里应带上派单号");
  }
});

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("宿主探测：没有可用 CLI 的机器直接报错，不伪装拉起成功", () => {
  const saved = process.env.CAPITALIST_WORKER_BIN;
  delete process.env.CAPITALIST_WORKER_BIN;
  const host = WorkerCommand.of().detectWorkerHost();
  if (saved) process.env.CAPITALIST_WORKER_BIN = saved;

  // 探测结果必须是某个“参与自动探测”的 impl 的 worker key；都没有时是 null，
  // 而不是凭空构造。名单从注册表推导，不在测试里抄一份。
  const auto = AgentRegistry.of()
    .workerHosts()
    .filter((impl) => impl.worker.detectPriority !== undefined)
    .map((impl) => impl.worker.key);
  assert.ok(host === null || auto.includes(host), `探测到了未声明可自动探测的宿主：${host}`);
});

test("状态文件仍可被两边读：监工停止不改任务数据", () => {
  const root = sandbox();
  const before = TaskStateModel.of().load(root);
  SupervisorRecordModel.of().requestSupervisorStop(root);
  const after = TaskStateModel.of().load(root);
  assert.equal(after.stage, before.stage);
  assert.equal(after.target, before.target);
});

test("停止使用哨兵文件，不会被心跳写回 running", () => {
  const root = sandbox();
  SupervisorRecordModel.of().saveSupervisor(root, runningRecord());

  SupervisorRecordModel.of().requestSupervisorStop(root);
  assert.equal(SupervisorRecordModel.of().stopRequested(root), true);

  // 另一个监工（或同一监工的下一调度节拍）写心跳，不能覆盖停止请求
  SupervisorRecordModel.of().saveSupervisor(root, {...runningRecord(), status: "running"});
  assert.equal(SupervisorRecordModel.of().stopRequested(root), true, "心跳不得覆盖停止请求");

  SupervisorRecordModel.of().clearStopFlag(root);
  assert.equal(SupervisorRecordModel.of().stopRequested(root), false);
});

test("已有监工运行中时，第二个拒绝启动", async () => {
  const root = sandbox();
  SupervisorRecordModel.of().saveSupervisor(root, runningRecord());

  const code = await LoopService.of().runSupervisor({
    root,
    tickSec: 1,
    once: true,
    workerHost: "claude",
    out: () => {
    },
  });
  assert.equal(code, 1, "同根第二个监工必须被拒绝");
});

function failedDispatch(root, id, shard, minutesAgo) {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at,
    stage: "S0",
    shard,
    action: "改 A",
    status: "failed",
    done_at: at,
  });
}

/*
 * 调度轮次用到的守卫：只提供红线与本机边界，不声明流程。
 * 派什么由台账里的派单决定，不由守卫决定。
 */
const MINIMAL_GUARD = {name: "minimal", data: {redlines: [], local_guard: {}}};

test("刚失败的派单按退避等待，不会每个调度节拍重新启动进程", () => {
  const root = sandbox();
  failedDispatch(root, "D-now", "a", 0);

  const verdict = __testing.step({
    root, policy: MINIMAL_GUARD, host: "claude", capacity: 0, wopts: {}, throttle: new SchedulingThrottle(),
  });
  assert.equal(verdict, "continue");
  assert.equal(DispatchReadsModel.of().readDispatches(root).filter((d) => d.status === "open").length, 0);
});

test("失败的派单在退避后重派，分片不会永久缺失", () => {
  const root = sandbox();
  failedDispatch(root, "D-old", "a", 5);

  __testing.step({
    root, policy: MINIMAL_GUARD, host: "claude", capacity: 0, wopts: {}, throttle: new SchedulingThrottle(),
  });

  const open = DispatchReadsModel.of().readDispatches(root).filter((d) => d.status === "open");
  assert.equal(open.length, 1, "退避到期后必须把这件事重新派出去");
  assert.equal(open[0].lineage, "D-old", "重派落在同一条派生链上，不另起一件事");
  assert.equal(open[0].attempt, 2, "重派要记第几次，供事后追溯");
});

test("已报完成等确认（review）的分片不再新建派单", () => {
  const root = sandbox();
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-rev",
    at: new Date().toISOString(),
    stage: "S0",
    shard: "a",
    action: "改 A",
    status: "review",
    attempt: 1,
    review_until: new Date(Date.now() + 180_000).toISOString(),
  });

  __testing.step({
    root, policy: MINIMAL_GUARD, host: "claude", capacity: 0, wopts: {}, throttle: new SchedulingThrottle(),
  });

  const open = DispatchReadsModel.of().readDispatches(root).filter((d) => d.status === "open");
  assert.equal(open.length, 0, "review 是进行中状态：确认前再派一张派单等于把同一件事做两遍");
});

test("复验派单的正文不被守卫刷新覆盖（否则复验退化成重做）", () => {
  const root = sandbox();
  const action = "复验（不是重做）：S0/a 改 A\n原要求：改 A";
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-ver",
    at: new Date().toISOString(),
    stage: "S0",
    shard: "a",
    action,
    status: "open",
    attempt: 1,
    source: "reverify",
  });

  __testing.step({
    root, policy: MINIMAL_GUARD, host: "claude", capacity: 0, wopts: {}, throttle: new SchedulingThrottle(),
  });

  const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === "D-ver");
  assert.equal(d.action, action, "复验派单带着自己的核对规则，不应被换成裸分片文字");
});

/**
 * 一个确实仍存活的 pid。
 *
 * 判活已经改成“心跳新鲜 + pid 仍在”：构造一个不存在的编号（早期写的 process.pid + 1000）
 * 现在会被正确判成“已停”，单实例用例就无法覆盖该分支。这里实际启动一个占位进程，使其存活至
 * 测试进程退出。
 */
let livePidCache = 0;

function livePid() {
  if (!livePidCache) {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    livePidCache = child.pid;
    /* 只为拿一个活 pid：unref 后子进程不拖住测试进程退出，收尾仍由下面的 exit 钩子杀。 */
    child.unref();
    process.on("exit", () => {
      try {
        process.kill(livePidCache);
      } catch {
        /* 已经退了 */
      }
    });
  }
  return livePidCache;
}

function runningRecord() {
  const now = new Date().toISOString();
  return {
    pid: livePid(),
    status: "running",
    started_at: now,
    heartbeat_at: now,
    heartbeat_ts: Date.now() / 1000,
    target: "重构计费服务",
    policy: "minimal",
    tick_sec: 5,
    worker_timeout_sec: 900,
    ticks: 2,
    max_workers: 1,
    worker_host: "claude",
  };
}

test("立即执行：一个调度节拍内腾出槽位并启动，运行中的派单挂起并标记为已让位", () => {
  const {chmodSync, writeFileSync: write} = require("node:fs");
  const {PreemptModel} = require("../dist/model/dispatch/PreemptModel.js");

  const base = mkdtempSync(join(tmpdir(), "capitalist-preempt-"));
  RootInitModel.of().createTaskRoot({target: "立即执行", policySpec: "minimal", root: base});

  /* 假 worker：不读命令、只保持存活，等测试结束时被结束。 */
  const fake = join(base, "fake-worker.js");
  write(fake, "#!/usr/bin/env node\nprocess.stdin.resume();\nsetTimeout(() => {}, 60000);\n");
  chmodSync(fake, 0o755);

  /* 一个确实存活的进程，模拟“正在运行的那一单”。 */
  const victim = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  victim.unref();
  const kill = (pid) => {
    try {
      process.kill(pid);
    } catch {
      /* 已经退出 */
    }
  };

  try {
    const at = new Date().toISOString();
    const common = {at, stage: "S0", action: "做点事", attempt: 1};
    DispatchWriteModel.of().appendDispatch(base, {
      id: "D-run", ...common,
      shard: "a",
      status: "claimed",
      worker: "W-run"
    });
    DispatchWriteModel.of().appendDispatch(base, {id: "D-2", ...common, shard: "b", status: "open"});
    DispatchWriteModel.of().appendDispatch(base, {id: "D-3", ...common, shard: "c", status: "open"});
    DispatchWriteModel.of().appendDispatch(base, {
      id: "D-imm",
      ...common,
      shard: "",
      status: "open",
      promoted_at: at,
      promoted_by: "user",
    });

    WorkersModel.of().registerWorker(base, {
      id: "W-run",
      host: "claude",
      pid: victim.pid,
      session: "W-run",
      dispatch: "D-run",
      shard: "a",
      stage: "S0",
      started_at: at,
      heartbeat_at: at,
      heartbeat_ts: Date.now() / 1000,
      status: "running",
      log: join(base, ".capitalist", "workers", "W-run", "output.log"),
    });

    /* 会话记录：先按正常派单算一次，记下它将来该续接的会话 id。 */
    const sessBefore = WorkerCommand.of().resolveSession(base, DispatchReadsModel.of().readDispatches(base).find((d) => d.id === "D-run"));

    const policy = {name: "minimal", data: {}};
    const saved = process.env.CAPITALIST_WORKER_BIN;
    process.env.CAPITALIST_WORKER_BIN = fake;
    const out = [];
    try {
      __testing.fillSlots({
        root: base,
        policy: policy,
        state: TaskStateModel.of().load(base),
        host: "claude",
        capacity: 1,
        wopts: {},
        throttle: new SchedulingThrottle()
      });
    } finally {
      if (saved === undefined) delete process.env.CAPITALIST_WORKER_BIN;
      else process.env.CAPITALIST_WORKER_BIN = saved;
    }

    const rows = DispatchReadsModel.of().readDispatches(base);
    assert.strictEqual(
      rows.find((d) => d.id === "D-imm").status,
      "claimed",
      `立即执行派单须在一个 tick 内被领取\n${out.join("\n")}`,
    );

    const run = rows.find((d) => d.id === "D-run");
    assert.strictEqual(run.status, "open", "运行中的派单退回排队，不得停留在 claimed");
    assert.ok(run.yielded_at, "让位要留痕，界面才能标“已让位”");
    assert.strictEqual(run.yielded_by, "D-imm");

    const victimRec = WorkersModel.of().loadWorker(base, "W-run");
    assert.strictEqual(victimRec.status, "suspended", "让位不是失败：worker 记 suspended");

    for (const id of ["D-2", "D-3"]) {
      const d = rows.find((x) => x.id === id);
      assert.strictEqual(d.status, "open");
      assert.ok(d.yielded_at, `${id} 也要标已让位（该派单被当前立即执行派单越过）`);
    }

    /* 计数：运行中只有立即执行那一个，其余算排队，挂起的进程不能继续算作运行中。 */
    const counts = ThreadPageService.of().buildThreadsPage(base, 500).counts;
    assert.strictEqual(counts.running, 1, `运行中应为 1：${JSON.stringify(counts)}`);
    assert.strictEqual(counts.queued, 3, `排队应为 3：${JSON.stringify(counts)}`);
    assert.strictEqual(counts.failed, 0, `让位不是失败：${JSON.stringify(counts)}`);

    const lease = PreemptModel.of().readPreemptLease(base);
    assert.ok(lease, "租约要保存（重启后据此恢复）");
    assert.strictEqual(lease.dispatch, "D-imm");
    assert.deepStrictEqual(lease.yielded, ["D-run", "D-2", "D-3"], "让位名单即让位前的顺序");

    /* 同一时刻只允许一个立即执行：第二张 promoted 单不占用槽位。 */
    DispatchWriteModel.of().appendDispatch(base, {
      id: "D-imm2",
      ...common,
      shard: "",
      status: "open",
      promoted_at: new Date().toISOString(),
    });
    __testing.fillSlots({
      root: base,
      policy: policy,
      state: TaskStateModel.of().load(base),
      host: "claude",
      capacity: 1,
      wopts: {},
      throttle: new SchedulingThrottle()
    });
    assert.strictEqual(
      DispatchReadsModel.of().readDispatches(base).find((d) => d.id === "D-imm2").status,
      "open",
      "已经有立即执行运行中时，第二张按普通置顶排队",
    );

    /* 结束立即执行单，再恢复。 */
    const imm = DispatchReadsModel.of().readDispatches(base).find((d) => d.id === "D-imm");
    const immWorker = WorkersModel.of().loadWorker(base, imm.worker);
    kill(immWorker.pid);
    DispatchWriteModel.of().settle(base, "D-imm", "done", "做完了");
    WorkersModel.of().saveWorker(base, {...immWorker, status: "exited"});
    __testing.releasePreemptLease(base, () => {
    });

    const after = DispatchReadsModel.of().readDispatches(base);
    for (const id of ["D-run", "D-2", "D-3"]) {
      const d = after.find((x) => x.id === id);
      assert.strictEqual(d.status, "open");
      assert.strictEqual(d.yielded_at, undefined, `${id} 恢复后不应保留让位标记`);
    }
    assert.strictEqual(PreemptModel.of().readPreemptLease(base), null, "租约应清除");
    assert.deepStrictEqual(
      DispatchTreeRules.of().openQueue(base)
        .map((d) => d.id)
        .filter((id) => id !== "D-imm2"),
      ["D-run", "D-2", "D-3"],
      "按原顺序恢复",
    );

    /* 恢复不等于重派：同一张单、同一条会话，下一次拉起是 --resume。 */
    const sessAfter = WorkerCommand.of().resolveSession(base, DispatchReadsModel.of().readDispatches(base).find((d) => d.id === "D-run"));
    assert.strictEqual(sessAfter.id, sessBefore.id, "恢复要接回同一条会话");
    assert.strictEqual(sessAfter.resume, true, "恢复不是从零开始");
  } finally {
    for (const w of WorkersModel.of().listWorkers(base)) if (w.pid > 0) kill(w.pid);
    kill(victim.pid);
  }
});
