/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 派单级暂停：启动标记、调度跳过、唤醒恢复、看板分档。
 *
 * 暂停是上次退出时未完成派单的默认状态，不是全局暂停：新派单照常执行，旧单等用户唤醒。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchTreeRules} = require("../dist/model/rules/DispatchTreeRules.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {LoopQueriesService} = require("../dist/service/loop/LoopQueriesService.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
const {SchedulingThrottle} = require("../dist/service/loop/phases/scheduling/SchedulingThrottle.js");
const {ThreadBucketService} = require("../dist/service/board/thread/ThreadBucketService.js");
const {ThreadsService} = require("../dist/service/board/thread/ThreadsService.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-pause-"));
  RootInitModel.of().createTaskRoot({target: "暂停测试", policySpec: "minimal", root});
  return root;
}

function put(root, id, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date().toISOString(),
    stage: "S1",
    shard: id,
    action: `做 ${id}`,
    status: "open",
    ...extra,
  });
}

const rowOf = (root, id) => DispatchReadsModel.of().readDispatches(root).find((d) => d.id === id);

test("启动只暂停未完成的派单，已结束的不处理", () => {
  const root = sandbox();
  put(root, "D-open");
  put(root, "D-claimed", {status: "claimed", worker: "W-1"});
  put(root, "D-done", {status: "done", done_at: new Date().toISOString()});

  const held = LoopQueriesService.of().holdLegacyDispatches(root);
  assert.strictEqual(held, 2, "open 与 claimed 各一张");

  const open = rowOf(root, "D-open");
  assert.ok(open.paused_at, "暂停标记要落盘");
  assert.strictEqual(open.paused_by, "startup");
  assert.strictEqual(open.status, "open", "暂停不改状态：该派单仍为待办派单");

  assert.strictEqual(rowOf(root, "D-done").paused_at, undefined, "已结束的派单不应被暂停");
});

test("暂停标记幂等：重复启动不刷新暂停时刻", () => {
  const root = sandbox();
  put(root, "D-a");
  LoopQueriesService.of().holdLegacyDispatches(root);
  const first = rowOf(root, "D-a").paused_at;

  const again = LoopQueriesService.of().holdLegacyDispatches(root);
  assert.strictEqual(again, 0, "已有标记的不重复写入");
  assert.strictEqual(rowOf(root, "D-a").paused_at, first, "暂停时刻应指向用户失去控制的那次启动");
});

test("暂停的派单不被领取，也不参与填槽", () => {
  const root = sandbox();
  put(root, "D-a");
  LoopQueriesService.of().holdLegacyDispatches(root);

  assert.strictEqual(DispatchTreeRules.of().firstOpenDispatch(root), undefined, "capitalist next 不能领取暂停的派单");
  assert.ok(DispatchReadsModel.of().pausedDispatches(root).some((d) => d.id === "D-a"));

  const policy = {name: "minimal", data: {}, stages: [{id: "S1", name: "执行"}]};
  __testing.fillSlots({
    root: root,
    policy: policy,
    state: TaskStateModel.of().load(root),
    host: "claude",
    capacity: 1,
    wopts: {},
    throttle: new SchedulingThrottle()
  });
  assert.strictEqual(rowOf(root, "D-a").status, "open", "填槽必须跳过暂停的派单");
  assert.strictEqual(WorkersModel.of().listWorkers(root).length, 0, "暂停的派单不拉起工作进程");
});

test("唤醒清除标记；失败的派单退回排队并清除终止字段", () => {
  const root = sandbox();
  put(root, "D-fail", {
    status: "failed",
    done_at: new Date().toISOString(),
    retry_verdict: "give_up",
    note: "连续失败",
  });
  assert.strictEqual(DispatchWriteModel.of().holdDispatch(root, "D-fail", "startup", "上次退出时未完成"), true);

  const r = DispatchWriteModel.of().wakeDispatch(root, "D-fail");
  assert.deepStrictEqual({from: r.from, to: r.to}, {from: "failed", to: "open"});

  const d = rowOf(root, "D-fail");
  assert.strictEqual(d.status, "open");
  assert.strictEqual(d.paused_at, undefined);
  assert.strictEqual(d.retry_verdict, undefined, "retry_verdict 保留会再次阻止重派");
  assert.strictEqual(d.done_at, undefined, "done_at 保留会被当作已终结");
  assert.ok(DispatchTreeRules.of().firstOpenDispatch(root), "唤醒后可被领取");
});

test("已结束的派单不唤醒：完成或关闭是终态", () => {
  const root = sandbox();
  put(root, "D-done", {status: "done", done_at: new Date().toISOString()});
  DispatchWriteModel.of().holdDispatch(root, "D-done", "startup", "测试");
  assert.strictEqual(DispatchWriteModel.of().wakeDispatch(root, "D-done"), null);
  assert.strictEqual(rowOf(root, "D-done").status, "done");
});

test("未暂停的派单不唤醒，返回 null", () => {
  const root = sandbox();
  put(root, "D-plain");
  assert.strictEqual(DispatchWriteModel.of().wakeDispatch(root, "D-plain"), null);
});

test("看板：暂停的派单独占一桶，会话状态与计数一致", () => {
  const root = sandbox();
  put(root, "D-p");
  LoopQueriesService.of().holdLegacyDispatches(root);

  assert.strictEqual(ThreadBucketService.of().bucketOfStatus("paused"), "paused");
  const counts = ThreadBucketService.of().taskCountsOf([
    {id: "a", status: "paused"},
    {id: "b", status: "queued"},
  ]);
  assert.strictEqual(counts.paused, 1);
  assert.strictEqual(counts.queued, 1);
  assert.strictEqual(counts.total, 2, "每条会话只进一个桶");

  const t = ThreadsService.of().buildThreads(root).find((x) => x.dispatch === "D-p");
  assert.ok(t, "暂停的派单要出现在队列中，否则用户看不到等待唤醒的状态");
  assert.strictEqual(t.status, "paused", "会话状态与卡片状态词同源");
});

test("暂停的派单算作待办：监工不因此转为待命", () => {
  const root = sandbox();
  put(root, "D-p", {status: "failed"});
  DispatchWriteModel.of().holdDispatch(root, "D-p", "startup", "测试");

  const snap = TaskStateModel.of().load(root);
  const policy = {name: "minimal", data: {}, stages: [{id: "S1", name: "执行", done: {type: "none"}}]};
  assert.strictEqual(LoopQueriesService.of().hasPendingWork(root, policy, snap), true, "队列中存在暂停的派单不等于“无待办”");
});

test("启动后新派单不受旧派单暂停影响：仍可被领取与填槽", () => {
  const root = sandbox();
  put(root, "D-old");
  LoopQueriesService.of().holdLegacyDispatches(root);
  /* 监工已运行中时宿主侧派入的单：没有暂停标记。 */
  put(root, "D-new");

  assert.strictEqual(DispatchTreeRules.of().firstOpenDispatch(root)?.id, "D-new", "暂停旧派单不妨碍新派单领取");

  const policy = {name: "minimal", data: {}, stages: [{id: "S1", name: "执行"}]};
  __testing.fillSlots({
    root: root,
    policy: policy,
    state: TaskStateModel.of().load(root),
    host: "claude",
    capacity: 1,
    wopts: {},
    throttle: new SchedulingThrottle()
  });
  assert.strictEqual(rowOf(root, "D-old").status, "open", "旧派单保持暂停");
  assert.strictEqual(rowOf(root, "D-new").status, "claimed", "新派单立即进入执行");
});
