/**
 * 用户关闭问题（“不再提醒”）。
 *
 * 判据：
 * - 问题关闭并留下 `user_dismissed` 原因码，与派单消失等被动关闭区分开。
 * - 关闭后该问题不进入待答队列，也不计入任务挂起。
 * - 监工收到的是关闭通知（带问题编号），不是答复；同一问题不能重复关闭。
 * - 本问题添加的暂停标记随关闭解除。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {AskDismissService} = require("../dist/service/board/message/AskDismissService.js");
const {ReloadCompareService} = require("../dist/service/context/ReloadCompareService.js");
const {AskHoldService} = require("../dist/service/loop/AskHoldService.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

const DIRS = [
  "runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions",
  "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root",
];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ask-dismiss-"));
  for (const d of DIRS) mkdirSync(join(root, ".capitalist", d), {recursive: true});
  return root;
}

function seedDispatch(root, id, extra = {}) {
  const rows = JsonFileUtils.of().readJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"));
  rows.push({
    id,
    at: new Date(Date.now() - 60_000).toISOString(),
    status: "reported",
    action: "把这一节补完",
    title: "补完这一节",
    shard: "s1",
    lineage: id,
    ...extra,
  });
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"), rows);
}

function qaRows(root) {
  return JsonFileUtils.of().readJsonl(join(root, ".capitalist", "inbox", "qa.jsonl"));
}

function events(root) {
  return JsonFileUtils.of().readJsonl(join(root, ".capitalist", "ledger", "events.jsonl"));
}

test("关闭问题：留下原因码，并告知监工", () => {
  const root = sandbox();
  seedDispatch(root, "12-1");
  const askId = InboxModel.of().appendAsk(root, {
    question: "旧样式要不要保留",
    shard: "s1",
    dispatch: "12-1",
    by: "worker",
  });

  const res = AskDismissService.of().dismiss(root, askId);
  assert.equal(res.ok, true, res.why);
  assert.equal(res.dispatch, "12-1");

  const ask = qaRows(root).find((r) => r.type === "ask" && r.id === askId);
  assert.equal(ask.status, "superseded");
  assert.equal(ask.closed_reason, "user_dismissed");
  assert.ok(ask.closed_at, "关闭时间应写入");

  assert.equal(InboxModel.of().openInboxAsks(root).length, 0, "关闭后不计入待答问题");
  assert.deepEqual([...AskHoldService.of().blockedTaskNos(root)], [], "关闭后不再挂起该任务");

  const dismissed = events(root).filter((e) => e.event === "ask_dismissed");
  assert.equal(dismissed.length, 1);
  assert.equal(dismissed[0].ask, askId);
  assert.equal(dismissed[0].dispatch, "12-1");
  assert.equal(dismissed[0].by, "user");

  // 关闭事件通过提示词上下文告知监工，不写入用户消息；用户消息会进入最近指令与批次判定。
  assert.deepEqual(ReloadCompareService.of().dismissedAskLines(root), [
    `- 问${askId} 已由用户关闭，不再提醒`,
  ]);
  assert.equal(events(root).some((e) => e.event === "supervisor_chat_ask"), false, "不写用户消息");
});

test("关闭通知只包含最后一条用户消息之后的事件", () => {
  const root = sandbox();
  const first = InboxModel.of().appendAsk(root, {question: "第一次提问", by: "supervisor"});
  assert.equal(AskDismissService.of().dismiss(root, first).ok, true);

  // 监工收到新的用户消息后，上一轮关闭事件已经注入，不再重复返回。
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "ledger", "events.jsonl"), [
    ...events(root),
    {event: "supervisor_chat_ask", from: "user", text: "继续", msg_id: "S0-U2S-1", at: new Date().toISOString()},
  ]);
  assert.deepEqual(ReloadCompareService.of().dismissedAskLines(root), []);

  const second = InboxModel.of().appendAsk(root, {question: "第二次提问", by: "supervisor"});
  assert.equal(AskDismissService.of().dismiss(root, second).ok, true);
  assert.deepEqual(ReloadCompareService.of().dismissedAskLines(root), [
    `- 问${second} 已由用户关闭，不再提醒`,
  ]);
});

test("同一问题不能重复关闭", () => {
  const root = sandbox();
  const askId = InboxModel.of().appendAsk(root, {question: "这一步要不要继续做", by: "worker"});

  assert.equal(AskDismissService.of().dismiss(root, askId).ok, true);
  const again = AskDismissService.of().dismiss(root, askId);
  assert.equal(again.ok, false);
  assert.match(again.why, /未找到待答问题/);
});

test("关闭收尾补派确认：同一批缺口不再重复提问", () => {
  const root = sandbox();
  const askId = InboxModel.of().appendAsk(root, {
    question: "本批任务已自动补派 1 轮，仍未达到要求。是否继续补派？",
    kind: "confirm",
    options: ["补派", "不补派"],
    by: "supervisor",
  });
  JsonFileUtils.of().writeJson(join(root, ".capitalist", "runtime", "wrapup.json"), {
    pending: {ask: askId, at: new Date().toISOString(), why: "缺口", items: [{action: "补一节", title: "补一节"}]},
    at: new Date().toISOString(),
  });

  assert.equal(AskDismissService.of().dismiss(root, askId).ok, true);
  const state = JsonFileUtils.of().readJson(join(root, ".capitalist", "runtime", "wrapup.json"), {});
  assert.equal(state.pending, undefined, "待确认轮次应清除");
  assert.ok(
    events(root).some((e) => e.event === "wrapup_gap_dismissed" && e.ask === askId),
    "记录关闭事件",
  );
});

test("关闭时解除本问题添加的暂停标记", () => {
  const root = sandbox();
  seedDispatch(root, "12-1");
  const askId = InboxModel.of().appendAsk(root, {
    question: "这一版要不要保留旧样式",
    shard: "s1",
    dispatch: "12-1",
    by: "worker",
  });
  seedDispatch(root, "13-1", {
    paused_at: new Date().toISOString(),
    paused_by: "supervisor",
    paused_reason: `asked:${askId}`,
    paused_scope: "ask",
    slot_held: true,
  });

  assert.deepEqual([...AskHoldService.of().blockedTaskNos(root)].sort(), [12, 13]);
  const res = AskDismissService.of().dismiss(root, askId);
  assert.equal(res.ok, true, res.why);

  const held = JsonFileUtils.of()
    .readJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"))
    .find((d) => d.id === "13-1");
  assert.equal(held.paused_reason, undefined, "问题挂起随关闭解除");
  assert.equal(held.paused_at, undefined);
  assert.deepEqual([...AskHoldService.of().blockedTaskNos(root)], []);

  const wake = events(root).find((e) => e.event === "dispatch_wake" && e.dispatch === "13-1");
  assert.equal(wake.by, `关闭 问${askId}`, "唤醒原因写明是关闭问题，不是答复");
});