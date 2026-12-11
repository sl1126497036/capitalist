/**
 * 看板清空：进程先终止、归档后再无拉起。
 *
 * 线上问题：清空只搬记录、不停进程，执行中的工作进程成了孤儿；长任务累计的派单超出
 * 线程视图的引用上限时留在台账里，清空后又被调度拉起；未读插话也能把失败链重新打开。
 *
 * 判据：
 *   1. 清空时处于执行中的进程被终止；
 *   2. 清空范围内的排队单不再执行；
 *   3. 清空后连续多个调度周期没有对应的拉起记录。
 */

const {IdMapModel} = require("../dist/model/record/IdMapModel.js");
const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, rmSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {NewDispatchModel} = require("../dist/model/dispatch/NewDispatchModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DirectivesService} = require("../dist/service/loop/DirectivesService.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {ProcessStore} = require("../dist/domain/worker/ProcessStore.js");
const {workers} = require("../dist/model/record/PathLayoutModel.js");
const {CommandRouterService} = require("../dist/service/board/command/CommandRouterService.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
const {SchedulingThrottle} = require("../dist/service/loop/phases/scheduling/SchedulingThrottle.js");
const POLICY = {name: "minimal", data: {}};
/** 长驻子进程充当工作进程：清空前必须保持运行，仅清空操作可终止。 */
/* 模板按空白拆 argv、不认引号内的空格：node 路径可能带空格，先做个无空格的替身链接。 */
const {symlinkSync} = require("node:fs");

function workerCmd(root) {
  const bin = join(root, "node-link");
  try {
    symlinkSync(process.execPath, bin);
  } catch {
    /* 已存在则直接用 */
  }
  return `${bin} -e setTimeout\\(\\(\\)=\\>{},60000\\)`;
}

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-clear-"));
  RootInitModel.of().createTaskRoot({target: "clear-test", policySpec: "minimal", root});
  return root;
}

function dropRoot(root) {
  try {
    rmSync(root, {recursive: true, force: true});
  } catch {
    /* 删除 shim 可能拦下清理 */
  }
}

function put(root, id, shard, status = "open") {
  NewDispatchModel.of().commitDispatch(
    root,
    NewDispatchModel.of().composeDispatch({
      id,
      shard,
      title: id,
      action: `做 ${id}`,
      status,
      source: "adhoc",
      attempt: 1
    }),
  );
}

function addWorker(root, id, dispatchId, shard, status) {
  const dir = workers.of(root, id);
  const now = new Date().toISOString();
  WorkersModel.of().registerWorker(root, {
    id,
    host: "test",
    pid: 4321,
    session: id,
    dispatch: dispatchId,
    shard,
    stage: "S0",
    started_at: now,
    heartbeat_at: now,
    heartbeat_ts: Date.now() / 1000,
    status,
    log: join(dir, "output.log"),
  });
}

/** 执行一个调度周期；`spawn` 决定这一轮是否真的拉起进程。 */
function tick(root, out = () => {
}) {
  return __testing.step({
    root,
    policy: POLICY,
    host: "claude",
    capacity: 1,
    wopts: {cmd: workerCmd(root)},
    throttle: new SchedulingThrottle(),
  });
}

function events(root) {
  return JsonFileUtils.of().readJsonl(join(root, ".capitalist/ledger/events.jsonl"));
}

async function waitDead(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!ProcessStore.of().pidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !ProcessStore.of().pidAlive(pid);
}

function killAll(root, extra = []) {
  for (const w of WorkersModel.of().listWorkers(root)) {
    if (w.pid > 0) {
      try {
        process.kill(w.pid, "SIGKILL");
      } catch {
        /* 已退出 */
      }
    }
  }
  for (const pid of extra) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* 已退出 */
    }
  }
}

test("清空：执行中的进程先终止，排队派单不再执行，连续多个周期无拉起记录", async () => {
  const root = sandbox();
  const pids = [];
  try {
    /* 一张执行中（真实进程）、一张排队，构成“含执行中与排队项”的清空场景。 */
    put(root, "D-run", "s-run");
    put(root, "D-queue", "s-queue");
    __testing.fillSlots({
      root: root,
      policy: POLICY,
      state: TaskStateModel.of().load(root),
      host: "claude",
      capacity: 1,
      wopts: {cmd: workerCmd(root)},
      throttle: new SchedulingThrottle()
    });

    const before = DispatchReadsModel.of().readDispatches(root);
    assert.deepEqual(before.map((d) => `${d.id}=${d.status}`).sort(), ["D-queue=open", "D-run=claimed"]);
    const running = WorkersModel.of().listWorkers(root).find((w) => w.dispatch === "D-run");
    assert.ok(running && running.pid > 0, "清空前必须有一个执行中的进程");
    assert.equal(ProcessStore.of().pidAlive(running.pid), true);
    pids.push(running.pid);

    /* 事件流只追加，按清空前的条数切分，避免同一毫秒内的时间比较误判。 */
    const seenBefore = events(root).length;
    const r = CommandRouterService.of().runCommand(root, {action: "clear-threads", bucket: "all"});
    assert.equal(r.ok, true);
    assert.equal(r.stopped, 1, "清空答复应记下终止的执行中进程");
    assert.equal(await waitDead(running.pid), true, "执行中的进程必须在清空返回后退出");

    assert.deepEqual(DispatchReadsModel.of().readDispatches(root), [], "清空后记录不得留下对应批次派单");
    assert.deepEqual(WorkersModel.of().listWorkers(root), [], "清空后进程记录应已归档");

    /* 连续多个调度周期：不得为这批单重新拉起任何进程。 */
    for (let i = 0; i < 3; i += 1) tick(root);
    assert.deepEqual(DispatchReadsModel.of().readDispatches(root), []);
    assert.deepEqual(WorkersModel.of().listWorkers(root), []);

    const after = events(root).slice(seenBefore);
    const launched = after.filter((e) => e.kind === "worker_start");
    assert.deepEqual(launched, [], "清空后不得出现新的 worker_start 记录");
    const revived = after.filter(
      (e) => e.kind === "dispatch_open" || e.kind === "dispatch_retry" || e.kind === "directive_rescue",
    );
    assert.deepEqual(revived, [], "清空后不得重开、重派或因插话而重开");
  } finally {
    killAll(root, pids);
    dropRoot(root);
  }
});

test("清空：未读插话不能再把已清理的失败链重新拉起", async () => {
  const root = sandbox();
  const pids = [];
  try {
    put(root, "D-fail", "s-fail");
    DispatchWriteModel.of().claimDispatch(root, "D-fail", "1-P1");
    DispatchWriteModel.of().settle(root, "D-fail", "failed", "失败待重派");
    addWorker(root, "1-P1", "D-fail", "s-fail", "exited");
    DirectivesService.of().appendDirective(root, {
      text: "接着做，补上缺失的部分",
      shard: "s-fail",
      target: "D-fail",
      lineage: "D-fail",
      via: "user",
      audience: "worker",
    });

    /* 先验证该插话确实会重新打开失败链，清空后同一条件不再成立。 */
    __testing.rescueOrphanDirectives(root, () => {
    });
    const reopened = DispatchReadsModel.of().readDispatches(root).filter((d) => d.status === "open");
    assert.equal(reopened.length, 1, "对照：未清空时插话会把失败链开成新派单");

    const seenBefore = events(root).length;
    const r = CommandRouterService.of().runCommand(root, {action: "clear-threads", bucket: "all"});
    assert.equal(r.ok, true);
    assert.deepEqual(DispatchReadsModel.of().readDispatches(root), [], "失败链与新开派单都应随清空归档");

    for (let i = 0; i < 3; i += 1) tick(root);
    assert.deepEqual(DispatchReadsModel.of().readDispatches(root), [], "清空后插话不得再开出同一条链的派单");
    const rescued = events(root).slice(seenBefore).filter((e) => e.kind === "directive_rescue");
    assert.deepEqual(rescued, []);
  } finally {
    killAll(root, pids);
    dropRoot(root);
  }
});

test("按桶清空只终止本桶的执行中进程，桶外的排队派单保留", async () => {
  const root = sandbox();
  const pids = [];
  try {
    put(root, "D-run", "s-run");
    put(root, "D-other", "s-other");
    __testing.fillSlots({
      root: root,
      policy: POLICY,
      state: TaskStateModel.of().load(root),
      host: "claude",
      capacity: 1,
      wopts: {cmd: workerCmd(root)},
      throttle: new SchedulingThrottle()
    });
    const running = WorkersModel.of().listWorkers(root).find((w) => w.dispatch === "D-run");
    assert.ok(running && running.pid > 0);
    pids.push(running.pid);

    const r = CommandRouterService.of().runCommand(root, {action: "clear-threads", bucket: "run"});
    assert.equal(r.ok, true);
    assert.equal(r.stopped, 1);
    assert.equal(await waitDead(running.pid), true);

    const left = DispatchReadsModel.of().readDispatches(root).map((d) => `${d.id}=${d.status}`);
    assert.deepEqual(left, ["D-other=open"], "桶外的排队派单必须保留");
    assert.deepEqual(WorkersModel.of().listWorkers(root), []);
  } finally {
    killAll(root, pids);
    dropRoot(root);
  }
});

test("同一张卡的派单超过会话引用上限时，清空仍搬走整条 lane，不留下可拉起的派单", async () => {
  const root = sandbox();
  try {
    /* 一条 lane 反复重派 25 次：卡片只汇总 20 条引用，其余 5 条若无补齐就会残留。 */
    for (let i = 1; i <= 25; i += 1) put(root, `D-many-${String(i).padStart(2, "0")}`, "s-many");
    assert.equal(DispatchReadsModel.of().readDispatches(root).length, 25);

    const r = CommandRouterService.of().runCommand(root, {action: "clear-threads", bucket: "queue"});
    assert.equal(r.ok, true);
    assert.deepEqual(DispatchReadsModel.of().readDispatches(root), [], "整条 lane 的排队派单必须全部清理");

    const seenBefore = events(root).length;
    for (let i = 0; i < 3; i += 1) tick(root);
    assert.deepEqual(DispatchReadsModel.of().readDispatches(root), [], "清空后不得留下可被下一轮拉起的派单");
    const launched = events(root).slice(seenBefore).filter((e) => e.kind === "worker_start");
    assert.deepEqual(launched, []);
  } finally {
    killAll(root);
    dropRoot(root);
  }
});
