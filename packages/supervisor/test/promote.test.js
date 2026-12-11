/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const {CommandRouterService} = require("../dist/service/board/command/CommandRouterService.js");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchTreeRules} = require("../dist/model/rules/DispatchTreeRules.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {TakeoverService} = require("../dist/service/loop/TakeoverService.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-promote-"));
  RootInitModel.of().createTaskRoot({target: "插队测试", policySpec: "minimal", root: base});
  return base;
}

function put(root, id, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date().toISOString(),
    stage: "S0",
    shard: id,
    action: `做 ${id}`,
    status: "open",
    ...extra,
  });
}

test("队列顺序：手动置顶 > 插队派单 > 记录顺序，后置顶的先入列", () => {
  const base = {
    id: "x",
    at: "",
    stage: "S0",
    action: "",
    status: "open",
  };
  const plain = {...base, id: "a"};
  const urgent = {...base, id: "b", urgent: true};
  const p1 = {...base, id: "c", urgent: true, promoted_at: "2026-11-01T10:00:00.000Z"};
  const p2 = {...base, id: "d", promoted_at: "2026-11-01T11:00:00.000Z"};

  const order = [plain, urgent, p1, p2]
    .map((d, i) => ({d, i}))
    .sort((x, y) => DispatchTreeRules.of().compareQueueOrder(x.d, y.d, x.i, y.i))
    .map((x) => x.d.id);

  assert.deepStrictEqual(order, ["d", "c", "b", "a"], `实际顺序 ${order.join(",")}`);
});

test("置顶只写 promoted_at：status 仍是 open，记录顺序不变", () => {
  const root = sandbox();
  put(root, "D-a");
  put(root, "D-b");
  const r = TakeoverService.of().promoteTask(root, "D-b");
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.ahead, 1, "D-a 原本排在目标派单前面，置顶要越过 1 张派单");

  const rows = DispatchReadsModel.of().readDispatches(root);
  assert.deepStrictEqual(rows.map((d) => d.id), ["D-a", "D-b"], "记录顺序不能被改动");
  const b = rows.find((d) => d.id === "D-b");
  assert.strictEqual(b.status, "open");
  assert.strictEqual(b.urgent, true);
  assert.ok(b.promoted_at, "promoted_at 必须落盘，否则调度层看不出这是手动置顶");
  assert.strictEqual(b.promoted_by, "user");
});

test("重复置顶：刷新时间而不是报错", () => {
  const root = sandbox();
  put(root, "D-a", {urgent: true, promoted_at: "2026-11-01T09:00:00.000Z"});
  put(root, "D-b");
  const r = TakeoverService.of().promoteTask(root, "D-a");
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.already, true);
  assert.ok(DispatchReadsModel.of().readDispatches(root).find((d) => d.id === "D-a").promoted_at > "2026-11-01T09:00:00.000Z");
});

test("运行中的派单不接受插队：给出原因，不改记录", () => {
  const root = sandbox();
  put(root, "D-run", {status: "claimed", worker: "W-1"});
  const r = TakeoverService.of().promoteTask(root, "D-run");
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /已在执行|已经运行中/);
  assert.strictEqual(DispatchReadsModel.of().readDispatches(root).find((d) => d.id === "D-run").urgent, undefined);
});

test("终态的派单不接受插队：属于唤醒，不是置顶", () => {
  const root = sandbox();
  put(root, "D-done", {status: "done"});
  const r = TakeoverService.of().promoteTask(root, "D-done");
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /终态|唤醒/);
});

test("看板接口：promote 使用同一套原语，答复说明越过了几张派单", () => {
  const root = sandbox();
  put(root, "D-a");
  put(root, "D-b");
  put(root, "D-c");
  const res = CommandRouterService.of().runCommand(root, {action: "promote", id: "D-c"});
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(res.ahead, 2);

  assert.throws(
    () => CommandRouterService.of().runCommand(root, {action: "promote", id: "nope"}),
    (e) => e.code === "target_missing",
    "不存在的派单不能当作成功",
  );
});

const {PreemptModel} = require("../dist/model/dispatch/PreemptModel.js");
test("立即执行答复：无其他立即执行任务时说明将腾出槽位，有则说明排在既有任务之后", () => {
  const root = sandbox();
  put(root, "D-run", {status: "claimed", worker: "W-run"});
  put(root, "D-now");
  put(root, "D-next");

  const first = TakeoverService.of().promoteTask(root, "D-now");
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.preempt, true, "空槽 / 可腾槽时应说明为真正插队");
  assert.strictEqual(first.behind, "", "前方没有阻挡的派单");

  /* 模拟监工已经为 D-now 腾出过槽位并将其拉起：派单为 claimed，租约在盘上。 */
  DispatchWriteModel.of().claimDispatch(root, "D-now", "W-now");
  PreemptModel.of().savePreemptLease(root, {
    dispatch: "D-now",
    worker: "W-now",
    at: new Date().toISOString(),
    yielded: []
  });
  const second = TakeoverService.of().promoteTask(root, "D-next");
  assert.strictEqual(second.ok, true);
  assert.strictEqual(second.preempt, false, "同一时刻只允许一个立即执行");
  assert.strictEqual(second.behind, "D-now");

  /* 立即执行单结束（退回排队）后租约失效，下一张才能再次真正插队。 */
  DispatchWriteModel.of().settle(root, "D-now", "done", "做完了");
  const third = TakeoverService.of().promoteTask(root, "D-next");
  assert.strictEqual(third.ok, true);
  assert.strictEqual(third.preempt, true, "上一个立即执行结束后，租约不再阻挡");
});

test("让位：运行中的派单退回排队，排队派单按原顺序编号，且都不是失败", () => {
  const root = sandbox();
  put(root, "D-run", {status: "claimed", worker: "W-run"});
  put(root, "D-2");
  put(root, "D-3");
  put(root, "D-imm");

  const rows = DispatchReadsModel.of().readDispatches(root);
  const order = PreemptModel.of().yieldOrder(rows, "D-imm").map((d) => d.id);
  assert.deepStrictEqual(order, ["D-run", "D-2", "D-3"], "让位顺序即让位前的队列顺序");

  const changed = PreemptModel.of().markYielded(root, order, "D-imm");
  assert.deepStrictEqual(changed, ["D-run", "D-2", "D-3"]);

  const after = DispatchReadsModel.of().readDispatches(root);
  for (const d of after) {
    if (d.id === "D-imm") continue;
    assert.strictEqual(d.status, "open", `${d.id} 退回排队，不是失败`);
    assert.ok(d.yielded_at, `${d.id} 应有让位时刻，否则界面看不出未推进的原因`);
    assert.strictEqual(d.yielded_by, "D-imm");
  }
  const ranks = Object.fromEntries(after.filter((d) => d.id !== "D-imm").map((d) => [d.id, d.yield_rank]));
  assert.deepStrictEqual(ranks, {"D-run": 0, "D-2": 1, "D-3": 2}, "恢复顺序写在记录上");

  /* 台账行序不动：让位不移动行，历史时间线不能被一次插队抹掉。 */
  assert.deepStrictEqual(after.map((d) => d.id), ["D-run", "D-2", "D-3", "D-imm"]);
});

test("恢复：清除标记、还原顺序；被领取时一并清除让位痕迹（不重复计数）", () => {
  const root = sandbox();
  put(root, "D-run", {status: "claimed", worker: "W-run"});
  put(root, "D-2");
  put(root, "D-3");
  put(root, "D-imm");

  PreemptModel.of().markYielded(root, ["D-run", "D-2", "D-3"], "D-imm");
  /* 让位期间新来一张普通派单：该派单不在让位名单中，恢复后应排在恢复组之后。 */
  put(root, "D-new");

  DispatchWriteModel.of().settle(root, "D-imm", "done", "立即执行的那一单做完了");
  const restored = PreemptModel.of().releaseYielded(root, "D-imm");
  assert.deepStrictEqual(restored.map((d) => d.id), ["D-run", "D-2", "D-3"], "恢复的是让位过的派单");
  assert.deepStrictEqual(
    DispatchTreeRules.of().openQueue(root).map((d) => d.id),
    ["D-run", "D-2", "D-3", "D-new"],
    "按原顺序恢复，让位期间新来的排在后面",
  );
  for (const d of DispatchReadsModel.of().readDispatches(root)) {
    assert.strictEqual(d.yielded_at, undefined, `${d.id} 恢复后不应保留让位标记`);
    assert.strictEqual(d.yielded_by, undefined);
  }

  /* 被领取即已回到执行，让位痕迹无须继续存在。 */
  DispatchWriteModel.of().claimDispatch(root, "D-run", "W-2");
  const run = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === "D-run");
  assert.strictEqual(run.status, "claimed");
  assert.strictEqual(run.yield_rank, undefined, "领取后不再参与排队排序");
});
