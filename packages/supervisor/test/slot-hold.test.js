/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 挂起等答复的派单：占一个并发名额，答复到达后当场重开。
 *
 * 进程上报后等不到裁决、问题挂在用户身上时，本进程停下即可，但不能把并发名额让出去：
 * 让出去意味着“正在等一个人”的该格被其他任务占用，答复回来时反而要排队。
 * 另一端是答复到达后的动作：仅投递而不重开时，派单须等待 sweep 的十分钟才会推进。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {SlotPlanningService} = require("../dist/service/loop/phases/scheduling/SlotPlanningService.js");
const {AnswerService} = require("../dist/service/loop/AnswerService.js");
const {DependencyRules} = require("../dist/model/rules/DependencyRules.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-slot-hold-"));
  RootInitModel.of().createTaskRoot({target: "挂起占槽", policySpec: "minimal", root});
  return root;
}

// 上报时刻远早于占用窗口：超出窗口后若未挂问题，该时间片应退回队列。
function reported(root, id) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date(Date.now() - 3_600_000).toISOString(),
    shard: id,
    action: `做 ${id}`,
    status: "reported",
    reported_at: new Date(Date.now() - 3_600_000).toISOString(),
  });
}

test("挂起等答复：超出占用窗口仍占槽位", () => {
  const root = sandbox();
  reported(root, "D-1");
  const rows = DispatchReadsModel.of().readDispatches(root);
  const svc = SlotPlanningService.of();

  assert.strictEqual(svc.awaitingVerdict(rows), 0, "没有挂问题的旧上报不再占槽");
  assert.strictEqual(svc.occupiedSlots(root, rows), 0);

  InboxModel.of().appendAsk(root, {
    question: "这一段要不要按新结构重做",
    kind: "choice",
    options: ["重做", "保留"],
    dispatch: "D-1",
    by: "supervisor",
  });

  assert.strictEqual(svc.awaitingVerdict(rows, svc.waitingOnUserOf(root)), 1);
  assert.strictEqual(svc.occupiedSlots(root, rows), 1, "等待的是用户答复，名额应保留");
});

test("挂起期间：子派单不开启", () => {
  const root = sandbox();
  reported(root, "D-1");
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-2",
    at: new Date().toISOString(),
    action: "在 D-1 的产出上继续",
    status: "open",
    parent: "D-1",
  });
  const rows = DispatchReadsModel.of().readDispatches(root);
  const child = rows.find((d) => d.id === "D-2");
  assert.strictEqual(DependencyRules.of().isReady(child, rows), false, "父派单未结束，子派单不得启动");
});

test("答复到达：无存活进程的挂起派单当场重开", () => {
  const root = sandbox();
  reported(root, "D-1");
  InboxModel.of().appendAsk(root, {
    question: "这一段要不要按新结构重做",
    kind: "choice",
    options: ["重做", "保留"],
    dispatch: "D-1",
    by: "supervisor",
  });
  const ask = InboxModel.of().openInboxAsks(root)[0];

  const res = AnswerService.of().answerQuestion(root, String(ask.id), {choice: "重做", by: "supervisor"});
  assert.strictEqual(res.ok, true);
  assert.notStrictEqual(res.resumed, "D-1", "应当重开成新派单");
  const rows = DispatchReadsModel.of().readDispatches(root);
  const fresh = rows.find((d) => d.id === res.resumed);
  assert.ok(fresh, "新派单要保存");
  assert.strictEqual(fresh.status, "open");
  assert.strictEqual(String(fresh.lineage), "D-1");
});

test("答复后重开：原派单不再被退回重派", () => {
  const root = sandbox();
  reported(root, "D-1");
  InboxModel.of().appendAsk(root, {
    question: "这一段要不要按新结构重做",
    kind: "choice",
    options: ["重做", "保留"],
    dispatch: "D-1",
    by: "supervisor",
  });
  const ask = InboxModel.of().openInboxAsks(root)[0];
  const res = AnswerService.of().answerQuestion(root, String(ask.id), {choice: "重做", by: "supervisor"});

  // 窗口压到 0：只要仍可退回就会立即退回。
  const swept = DispatchWriteModel.of().sweepReported(root, {maxAgeMs: 0});
  assert.deepStrictEqual(swept.reopened.map((d) => d.id), [], "原派单已被接续，不得再退回一条并行派单");
  assert.strictEqual(res.resumed, "1-1");
});
