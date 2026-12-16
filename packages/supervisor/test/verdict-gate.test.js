/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 防死循环的两道闸只能约束各自针对的结论。
 *
 * 曾经第二道闸无条件 `return true`，把 `applyVerdict` 所有结论都拦在分派之前：
 * 判定层给出的 accept 落不到派单上，派单永远停在 `reported`，看板一直显示“待裁决”；
 * 第一道闸又对每条结论计数，同一条链上多来两条消息便耗尽重做预算，连 accept 也被降级为人工裁决。
 * 此处用例固定以下三项：accept 能结单、转人工标记不拦结局、重做预算仅计 requeue/reject。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {DispatchModel} = require("../dist/model/record/DispatchModel.js");
const {MqService, LIMITS} = require("../dist/service/loop/MqService.js");
const {VerdictService} = require("../dist/service/loop/VerdictService.js");
const {TriageService} = require("../dist/service/judge/TriageService.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-verdict-gate-"));
  RootInitModel.of().createTaskRoot({target: "裁决闸门", policySpec: "minimal", root});
  return root;
}

function put(root, id, status = "reported") {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date(Date.now() - 60_000).toISOString(),
    shard: id,
    action: `做 ${id}`,
    status,
    lineage: id,
    reported_at: new Date(Date.now() - 60_000).toISOString(),
  });
}

function rowOf(root, id) {
  return DispatchReadsModel.of().readDispatches(root).find((d) => d.id === id);
}

// 重派后新进程认领该派单，行上换回 claimed；appendDispatch 只追加，不能拿来改已有行。
function reclaim(root, id) {
  DispatchModel.of().mutateRow(root, id, (cur) => ({...cur, status: "claimed"}));
}

function msgOf(id, kind = "done") {
  return {id: `${id}-msg`, from: "W", dispatch: id, shard: id, lineage: id, kind, needs: "none", text: "做完了"};
}

// 转人工的问句与选项由监工给出（判定层只解析、不代拟），调用方按需传入。
const ASK = {question: "这条按哪种方式收尾？", options: ["保留现有实现并结单", "按新的验收标准重做"]};

function apply(root, id, decision, kind, ask) {
  VerdictService.of().applyVerdict({
    root,
    state: {},
    msg: msgOf(id, kind),
    verdict: {decision, why: `判定为 ${decision}`, fallback: false, ...(ask ? {ask} : {})},
    out: () => {
    },
  });
}

test("accept 把上报中的派单结为 done", () => {
  const root = sandbox();
  put(root, "V-1");
  apply(root, "V-1", "accept");
  const d = rowOf(root, "V-1");
  assert.strictEqual(d.status, "done", "裁决通过必须落到派单，否则看板一直显示待裁决");
  assert.match(String(d.note ?? ""), /监工裁决通过/, "结案理由写进派单");
  assert.ok(d.done_at, "结束时刻要落盘");
});

test("已转过人工的链，accept 照常将派单结案", () => {
  const root = sandbox();
  put(root, "V-2");
  MqService.of().markTriageEscalated("V-2");
  apply(root, "V-2", "accept");
  assert.strictEqual(rowOf(root, "V-2").status, "done", "转人工标记只挡重复登记 ask，不挡结局");
});

test("同一条链只登记一条转人工 ask", () => {
  const root = sandbox();
  put(root, "V-3");
  const before = InboxModel.of().openInboxAsks(root).length;
  apply(root, "V-3", "escalate", "done", ASK);
  apply(root, "V-3", "escalate", "done", ASK);
  const asks = InboxModel.of().openInboxAsks(root);
  assert.strictEqual(asks.length - before, 1, "第二次出现同样的 escalate 时不再登记");
  assert.strictEqual(rowOf(root, "V-3").status, "open", "转人工的派单挂起在队列里等用户决策");
  assert.ok(rowOf(root, "V-3").paused_at, "挂起时应写暂停标记，调度层才不会再次拉起进程");
});

test("重做预算：requeue/reject 之外的结论不计数", () => {
  const root = sandbox();
  put(root, "V-4", "claimed");
  // 先来两条给出结局/无需动作的结论，再来 requeue；预算未被它们耗尽，requeue 照常执行。
  apply(root, "V-4", "nudge", "say");
  apply(root, "V-4", "nudge", "say");
  apply(root, "V-4", "requeue");
  assert.strictEqual(rowOf(root, "V-4").status, "failed", "requeue 将进行中的派单结为 failed 等待重派");
});

test("requeue 超过上限后降级为人工裁决", () => {
  const root = sandbox();
  put(root, "V-5", "claimed");
  for (let i = 1; i <= LIMITS.triageRedoLimit; i += 1) {
    apply(root, "V-5", "requeue");
    assert.strictEqual(rowOf(root, "V-5").status, "failed", `第 ${i} 次仍在额度内`);
    reclaim(root, "V-5");
  }
  /*
   * 超限发生在同步段，此时等不了模型：只登记事由（`ask_pending`），问句与选项由下一轮生成。
   * 这里断言事由已登记，而不是断言已有一条带选项的问题。
   */
  const pendingOf = (cause) => TriageService.of().pendingAskFacts(root).filter((x) => x.cause === cause);
  const asked = InboxModel.of().openInboxAsks(root).length;
  apply(root, "V-5", "requeue", "done", ASK);
  assert.strictEqual(rowOf(root, "V-5").status, "claimed", "超限不再重开，停在原位");
  assert.strictEqual(InboxModel.of().openInboxAsks(root).length, asked, "同步段不直接写问题");
  assert.strictEqual(pendingOf("redo-gate").length, 1, "超限转人工，登记一条待拟提问的事由");
});

test("用户取消后迟到的裁决不再处理：派单保持终态", () => {
  const root = sandbox();
  put(root, "V-6", "canceled");
  DispatchModel.of().mutateRow(root, "V-6", (cur) => ({...cur, by: "user"}));

  apply(root, "V-6", "accept");
  assert.strictEqual(rowOf(root, "V-6").status, "canceled", "已取消的派单不得被裁决改回执行");

  const dropped = JsonFileUtils.of()
    .readJsonl(LedgerModel.of().eventsPath(root))
    .filter((e) => String(e.event) === "verdict_dropped");
  assert.strictEqual(dropped.length, 1, "丢弃要留痕");
  assert.strictEqual(dropped[0].reason, "user_canceled");
});
