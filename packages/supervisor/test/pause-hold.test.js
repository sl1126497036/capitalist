/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 单任务暂停：进程结束、名额留住、唤醒回原位。
 *
 * 三种暂停共用 `PauseService.pauseDispatches`：单任务传一个 id，暂停调度传全部。
 * 本文件验证“留位”这一差异：运行中的派单暂停后仍占一个并发名额，唤醒后立即恢复，不排到队尾。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {PauseService} = require("../dist/service/loop/PauseService.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-pause-hold-"));
  RootInitModel.of().createTaskRoot({target: "暂停留位", policySpec: "minimal", root});
  return root;
}

function put(root, id, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date(Date.now() - 60_000).toISOString(),
    stage: "S1",
    shard: id,
    action: `做 ${id}`,
    status: "open",
    ...extra,
  });
}

function worker(root, id, dispatch, status = "running") {
  WorkersModel.of().registerWorker(root, {
    id,
    host: "generic",
    pid: 0,
    session: `s-${id}`,
    dispatch,
    shard: dispatch,
    stage: "S1",
    started_at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat_at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat_ts: Date.now() / 1000 - 60,
    status,
    log: join(root, ".capitalist", "workers", id, "output.log"),
  });
}

const rowOf = (root, id) => DispatchReadsModel.of().readDispatches(root).find((d) => d.id === id);

test("单任务暂停：进程结束，派单退回排队并留一个名额", () => {
  const root = sandbox();
  put(root, "D-run", {status: "claimed", worker: "W-run"});
  put(root, "D-queue");
  worker(root, "W-run", "D-run");

  const r = PauseService.of().pauseDispatch(root, "D-run", "user", "用户暂停");
  assert.strictEqual(r.ok, true);

  const d = rowOf(root, "D-run");
  assert.strictEqual(d.status, "open", "claimed 必须退回 open，否则回收会判成进程丢失");
  assert.strictEqual(d.paused_from, "running");
  assert.strictEqual(d.slot_held, true, "运行中的派单暂停后应继续占名额");
  assert.strictEqual(WorkersModel.of().loadWorker(root, "W-run").status, "exited", "进程记录按退出收尾，不记失败");

  assert.strictEqual(rowOf(root, "D-queue").paused_at, undefined, "只暂停指定的一张");
  assert.strictEqual(PauseService.of().pauseDispatch(root, "D-run", "user", "重复暂停").ok, true, "重复暂停幂等");
});

test("暂停调度：批量标记但不留名额，唤醒单个派单时不受冻结额度限制", () => {
  const root = sandbox();
  put(root, "D-run", {status: "claimed", worker: "W-run"});
  put(root, "D-queue");
  worker(root, "W-run", "D-run");

  const marks = PauseService.of().pauseAll(root, "board", "调度暂停");
  assert.strictEqual(marks.marked, 2);
  for (const id of ["D-run", "D-queue"]) {
    const d = rowOf(root, id);
    assert.ok(d.paused_at);
    assert.strictEqual(d.slot_held, undefined, "调度暂停由门闩拦住整轮调度，不再额外占位");
  }
});

test("唤醒清除标记与留位，派单回到原来的队列位置", () => {
  const root = sandbox();
  put(root, "D-first", {status: "claimed", worker: "W-first"});
  put(root, "D-second");
  worker(root, "W-first", "D-first");

  PauseService.of().pauseDispatch(root, "D-first", "user", "用户暂停");
  const woken = PauseService.of().wakeDispatch(root, "D-first", "user");
  assert.deepStrictEqual({from: woken.from, to: woken.to}, {from: "open", to: "open"});

  const d = rowOf(root, "D-first");
  assert.strictEqual(d.paused_at, undefined);
  assert.strictEqual(d.slot_held, undefined);
  assert.strictEqual(d.status, "open");
  assert.strictEqual(rowOf(root, "D-first").pause_note ?? "", "", "唤醒不额外改写派单");

  const order = DispatchReadsModel.of().readDispatches(root).map((x) => x.id);
  assert.deepStrictEqual(order, ["D-first", "D-second"], "记录顺序即队列顺序，暂停不改变先后");
});
