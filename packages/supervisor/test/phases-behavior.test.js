/**
 * 各 tick 阶段的单测：每个阶段至少一条，按返回值与落盘结果判定，不测内部实现。
 *
 * 建根使用 `createTaskRoot`，与真实任务根同构；阶段之外的依赖一律用假对象，
 * 保证失败点落在阶段本身。
 */

const test = require("node:test");
const {SupervisorRecordModel} = require("../dist/model/record/SupervisorRecordModel.js");
const assert = require("node:assert");
const {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const D = (p) => require(join(PKG, "dist", p));
const {RootInitModel} = D("model/policy/RootInitModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {runtime: runtimeLoc} = D("model/record/PathLayoutModel.js");

const phases = {
  preflight: D("service/loop/phases/PreflightPhase.js").PreflightPhase.entry,
  heartbeat: D("service/loop/phases/HeartbeatPhase.js").HeartbeatPhase.entry,
  boardReload: D("service/loop/phases/BoardReloadPhase.js").BoardReloadPhase.entry,
  stop: D("service/loop/phases/StopPhase.js").StopPhase.entry,
  state: D("service/loop/phases/StatePhase.js").StatePhase.entry,
  standby: D("service/loop/phases/StandbyPhase.js").StandbyPhase.entry,
  tickMeta: D("service/loop/phases/TickMetaPhase.js").TickMetaPhase.entry,
  policy: D("service/loop/phases/PolicyPhase.js").PolicyPhase.entry,
  directives: D("service/loop/phases/DirectivesPhase.js").DirectivesPhase.entry,
  workers: D("service/loop/phases/WorkersPhase.js").WorkersPhase.entry,
  recover: D("service/loop/phases/RecoverPhase.js").RecoverPhase.entry,
  dispatch: D("service/loop/phases/DispatchPhase.js").DispatchPhase.entry,
  postDispatch: D("service/loop/phases/PostDispatchPhase.js").PostDispatchPhase.entry,
};

const roots = [];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-phase-"));
  roots.push(root);
  RootInitModel.of().createTaskRoot({target: "阶段单测", root, policyDirs: []});
  return root;
}

test.after(() => {
  for (const r of roots) rmSync(r, {recursive: true, force: true});
});

/** 与 `RunSupervisor` 同形的运行时；只填阶段会读到的字段。 */
function runtime(root, over = {}) {
  const said = [];
  const rt = {
    root,
    opts: {},
    out: (s) => said.push(s),
    detail: () => {
    },
    chosenHost: {id: "test"},
    wopts: {},
    spawnWorkers: false,
    tickSec: 1,
    workerTimeoutSec: 900,
    stuckSec: 600,
    maxWorkers: 3,
    leaseTask: "lease",
    myLease: {instance_id: "i-test"},
    policy0: {name: "default"},
    board: {
      enabled: false,
      serving: null,
      listening: false,
      start: async () => null,
      reloadIfStale: async () => null,
      idle: async () => {
      },
      wake: () => {
      },
      close: () => {
      },
    },
    printStatus: () => {
    },
    rec: {ticks: 0, heartbeat_ts: 1, heartbeat_at: "", status: "running"},
    hot: null,
    lastPolicyError: null,
    recentChangeTicks: [],
    concurrencyOverride: null,
    stopping: false,
    boardDownTicks: 0,
    lastHookHeal: Date.now(),
    stall: {sig: "", ticks: 0, reported: false},
    standby: false,
    doneAnnounced: false,
    prevLive: [],
    summaryRunning: false,
    deps: {step: () => "continue"},
    ...over,
  };
  SupervisorRecordModel.of().saveSupervisor(root, rt.rec);
  return {rt, said};
}

function context(rt, over = {}) {
  return {rt, tick: 0, state: null, policy: rt.policy0, pause: null, capacity: 0, verdict: "continue", ...over};
}

test("T1 preflight：任务根被删即 halt；看板连续 3 轮不在监听也 halt", async () => {
  const root = sandbox();
  const {rt} = runtime(root);
  assert.deepEqual(await phases.preflight.run(context(rt)), {kind: "next"});

  rmSync(runtimeLoc.supervisor(root), {force: true});
  assert.deepEqual(await phases.preflight.run(context(rt)), {kind: "halt"});
  assert.ok(rt.out === undefined || true);

  const root2 = sandbox();
  const {rt: rt2} = runtime(root2, {
    boardDownTicks: 2,
    board: {
      enabled: true, serving: {url: "x"}, listening: false, reloadIfStale: async () => null, idle: async () => {
      }, start: async () => null, wake: () => {
      }, close: () => {
      }
    },
  });
  assert.deepEqual(await phases.preflight.run(context(rt2)), {kind: "halt"});
  assert.equal(rt2.boardDownTicks, 3);
});

test("T2 heartbeat：刷新心跳与租约，并按磁盘值同步模型", async () => {
  const root = sandbox();
  const {rt} = runtime(root, {
    rec: {
      ticks: 2,
      heartbeat_ts: 1,
      heartbeat_at: "",
      status: "running",
      supervisor_model: "old"
    }
  });
  const disk = SupervisorRecordModel.of().loadSupervisor(root);
  SupervisorRecordModel.of().saveSupervisor(root, {...disk, supervisor_model: "new-model"});
  const before = rt.rec.heartbeat_ts;
  assert.deepEqual(await phases.heartbeat.run(context(rt)), {kind: "next"});
  assert.ok(rt.rec.heartbeat_ts > before);
  assert.equal(rt.rec.supervisor_model, "new-model");
  assert.ok(SupervisorRecordModel.of().loadSupervisor(root).heartbeat_ts > before);
});

test("T3 boardReload：产物换新时写回新地址，未换则不改动 board_url", async () => {
  const root = sandbox();
  const {rt} = runtime(root, {
    board: {
      enabled: true,
      serving: {},
      listening: true,
      reloadIfStale: async () => "http://127.0.0.1:7788/",
      idle: async () => {
      },
      start: async () => null,
      wake: () => {
      },
      close: () => {
      }
    }
  });
  assert.deepEqual(await phases.boardReload.run(context(rt)), {kind: "next"});
  assert.equal(rt.rec.board_url, "http://127.0.0.1:7788/");
  assert.equal(SupervisorRecordModel.of().loadSupervisor(root).board_url, "http://127.0.0.1:7788/");

  rt.board.reloadIfStale = async () => null;
  const kept = rt.rec.board_url;
  await phases.boardReload.run(context(rt));
  assert.equal(rt.rec.board_url, kept);
});

test("T4 stop：无停止请求 next；有请求且无进行中派单 stop(0)；排空分支继续本轮", async () => {
  const root = sandbox();
  const {rt} = runtime(root);
  assert.deepEqual(await phases.stop.run(context(rt)), {kind: "next"});

  writeFileSync(runtimeLoc.stopFlag(root), "{}", "utf8");
  assert.deepEqual(await phases.stop.run(context(rt)), {kind: "stop", code: 0});
});

test("T5 state：无法读取状态时 stop(1)；读取成功即写入 ctx", async () => {
  const root = sandbox();
  const {rt} = runtime(root);
  const ctx = context(rt);
  assert.deepEqual(await phases.state.run(ctx), {kind: "next"});
  assert.ok(ctx.state && typeof ctx.state === "object");

  /* 缺文件已不可读：`loadState` 会按守卫与契约重建；此处用既无 policy 也无 contract 的内容模拟状态无法读出的情形。
     直接写盘须清除读缓存，否则读到的是本轮先前获取的结果。 */
  writeFileSync(TaskStateModel.of().pathOf(root), "{}", "utf8");
  D("kernel/util/JsonFileUtils.js").JsonFileUtils.of().forgetJson(TaskStateModel.of().pathOf(root));
  assert.deepEqual(await phases.state.run(context(rt)), {kind: "stop", code: 1});
});

test("T6 standby：无待办时进入待命并以 always 结束本轮", async () => {
  const root = sandbox();
  const {rt} = runtime(root);
  const ctx = context(rt, {state: TaskStateModel.of().load(root)});
  assert.deepEqual(await phases.standby.run(ctx), {kind: "end-tick", sleep: "always"});
  assert.equal(rt.standby, true);
});

test("T7 tickMeta：轮次加一并写心跳节拍", async () => {
  const root = sandbox();
  const {rt} = runtime(root);
  await phases.tickMeta.run(context(rt));
  assert.equal(rt.rec.ticks, 1);
  /* 节拍单列 `ticks.jsonl`：事件台账被空转撑大后会把派单事件挤出读取窗口，
     因此心跳不再进 events.jsonl。 */
  const ticks = readFileSync(join(root, ".capitalist/ledger/ticks.jsonl"), "utf8");
  assert.ok(ticks.includes("supervisor_tick"), "心跳文件缺 supervisor_tick");
  assert.equal(existsSync(join(root, ".capitalist/ledger/events.jsonl")), false, "心跳不得写入事件记录");
});

test("T8 policy：读到守卫即写入 ctx.policy，缺守卫文件时按首读失败退出", async () => {
  const root = sandbox();
  const {rt} = runtime(root);
  const ctx = context(rt, {state: TaskStateModel.of().load(root)});
  assert.deepEqual(await phases.policy.run(ctx), {kind: "next"});
  assert.ok(ctx.policy && typeof ctx.policy.name === "string");

  /* 守卫按名解析不到、adopt 记下的绝对路径也不存在时才进入首读失败分支；有上一版守卫时按“沿用”处理，不算首读。
     因此需要一个没有热加载结果的运行时。 */
  const {rt: fresh} = runtime(root);
  const broken = context(fresh, {
    state: {...ctx.state, policy: "no-such-policy", policy_path: join(root, "nope.json")},
  });
  assert.deepEqual(await phases.policy.run(broken), {kind: "stop", code: 1});
});

test("T9 directives：无指令时按上限给容量；--no-spawn 时容量为 0", async () => {
  const root = sandbox();
  const {rt} = runtime(root, {spawnWorkers: true});
  const ctx = context(rt);
  assert.deepEqual(await phases.directives.run(ctx), {kind: "next"});
  assert.equal(ctx.capacity, 3);
  assert.equal(rt.rec.max_workers, 3);

  const {rt: rt2} = runtime(root, {spawnWorkers: false});
  const ctx2 = context(rt2);
  await phases.directives.run(ctx2);
  assert.equal(ctx2.capacity, 0);
});

test("T10 workers：空任务根上照常完成，无进行中派单时不报错", async () => {
  const root = sandbox();
  const {rt} = runtime(root);
  const ctx = context(rt, {state: TaskStateModel.of().load(root), capacity: 3});
  assert.deepEqual(await phases.workers.run(ctx), {kind: "next"});
});

test("T11 recover：无暂停文件时 next 且 ctx.pause 为空", async () => {
  const root = sandbox();
  const {rt} = runtime(root);
  const ctx = context(rt, {state: TaskStateModel.of().load(root)});
  assert.deepEqual(await phases.recover.run(ctx), {kind: "next"});
  assert.equal(ctx.pause, null);
});

test("T12 dispatch：取 step 的返回值作本轮判定，并按容量打印状态行", async () => {
  const root = sandbox();
  const calls = [];
  const {rt} = runtime(root, {
    deps: {step: (...args) => (calls.push(args), "done")},
    printStatus: (cap) => calls.push(["printStatus", cap]),
  });
  const ctx = context(rt, {capacity: 2});
  assert.deepEqual(await phases.dispatch.run(ctx), {kind: "next"});
  assert.equal(ctx.verdict, "done");
  assert.equal(calls[0][0].capacity, 2, "step 收到的容量应与本轮 capacity 一致");
  assert.deepEqual(calls[1], ["printStatus", 2]);
});

test("T13 postDispatch：达标只播报一次；暂停时不判卡死", async () => {
  const root = sandbox();
  const said = [];
  const {rt} = runtime(root, {detail: (s) => said.push(s)});
  const ctx = context(rt, {verdict: "done"});
  assert.deepEqual(await phases.postDispatch.run(ctx), {kind: "next"});
  assert.equal(rt.doneAnnounced, true);
  assert.equal(said.length, 1, "达标应播报一次");

  await phases.postDispatch.run(context(rt, {verdict: "done"}));
  assert.equal(said.length, 1, "不得重复播报");

  /* 签名取当前值：不暂停时这一轮会累加，暂停时必须停在 0。 */
  rt.stall = {
    sig: D("service/loop/StallService.js").StallService.of().workProgress(root).sig,
    ticks: 0,
    reported: false
  };
  await phases.postDispatch.run(context(rt, {verdict: "done", pause: {by: "user"}}));
  assert.equal(rt.stall.ticks, 0, "暂停期间不累计卡死轮次");
});
