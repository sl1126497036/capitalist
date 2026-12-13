/**
 * 提问期间的挂起。
 *
 * 判据：同一任务有未答问题时该任务不再被调度；按任务暂停只动点名任务，保留并发名额；
 * 答复后仅解除本次提问添加的标记，用户手动设置的暂停与全局暂停不受影响。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const {AskHoldService} = require("../dist/service/loop/AskHoldService.js");
const {AnswerService} = require("../dist/service/loop/AnswerService.js");
const {SlotPlanningService} = require("../dist/service/loop/phases/scheduling/SlotPlanningService.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

const DIRS = [
  "runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions",
  "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root",
];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ask-hold-"));
  for (const d of DIRS) mkdirSync(join(root, ".capitalist", d), {recursive: true});
  return root;
}

// 一条派单：`status` 决定该派单处于排队、运行中还是已上报。
function seedDispatch(root, id, extra = {}) {
  const rows = JsonFileUtils.of().readJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"));
  rows.push({
    id,
    at: new Date(Date.now() - 60_000).toISOString(),
    status: "open",
    action: `把 ${id} 做完`,
    title: `任务 ${id}`,
    shard: "s1",
    lineage: id.split("-")[0],
    ...extra,
  });
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"), rows);
}

function seedAsk(root, dispatch, extra = {}) {
  return InboxModel.of().appendAsk(root, {
    question: "这一版要不要保留旧样式",
    shard: "s1",
    dispatch,
    by: "worker",
    ...extra,
  });
}

function rowsOf(root) {
  return JsonFileUtils.of().readJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"));
}

test("同一任务有未答问题时不再派发新派单，其他任务不受影响", () => {
  const root = sandbox();
  seedDispatch(root, "71-1", {status: "reported"});
  seedDispatch(root, "71-2");
  seedDispatch(root, "72-1");
  seedAsk(root, "71-1");

  const hold = AskHoldService.of().blockedTaskNos(root);
  assert.deepEqual([...hold], [71]);

  const ready = SlotPlanningService.of()
    .readyOpenOf(rowsOf(root), new Map(), {all: false, shards: []}, hold)
    .map((d) => String(d.id));
  assert.ok(!ready.includes("71-2"), "有未答问题的任务不应新建派单");
  assert.ok(ready.includes("72-1"), "其他任务不受影响");
});

test("按任务暂停保留名额，答复后仅解除本次提问添加的标记", () => {
  const root = sandbox();
  seedDispatch(root, "71-1", {status: "reported"});
  seedDispatch(root, "72-1", {status: "claimed"});
  seedDispatch(root, "74-1");
  seedDispatch(root, "73-1", {
    paused_at: new Date().toISOString(),
    paused_by: "user",
    paused_reason: "用户手动暂停",
  });
  const ask = seedAsk(root, "71-1");

  const out = AskHoldService.of().holdTasks(root, ask, [72, 73, 74], ["71-1"]);
  assert.deepEqual(out.marked, ["72-1", "74-1"], "手动暂停的派单不重复标记");

  // 运行中的该派单保留名额，恢复后直接启动；排队单原本未占用名额，仅冻结状态。
  const held = rowsOf(root).find((d) => d.id === "72-1");
  assert.equal(held.slot_held, true, "运行中派单应保留并发名额");
  assert.equal(rowsOf(root).find((d) => d.id === "74-1").slot_held, undefined);
  assert.match(String(held.paused_reason), new RegExp(`^asked:${ask}$`));

  InboxModel.of().markAskHold(root, ask, [71, 72]);
  // 记录中的范围与添加标记的派单取并集：监工仅登记一部分，标记过的派单也应计入。
  assert.deepEqual(AskHoldService.of().heldTasksOf(root, InboxModel.of().openInboxAsks(root)[0]), [71, 72, 74]);

  // 答复后本问题添加的标记解除，用户手动设置的暂停保留。
  AnswerService.of().answerQuestion(root, ask, {text: "保留旧样式", by: "supervisor"});
  const after = rowsOf(root);
  assert.equal(after.find((d) => d.id === "72-1").paused_at, undefined, "答复后应恢复");
  assert.ok(after.find((d) => d.id === "73-1").paused_at, "用户手动暂停不应被答复解除");
});
