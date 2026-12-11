/**
 * 答复待裁决问题：答复要送回原派单，已结束的派单重开一单继续执行。
 *
 * 判据：答复记录落盘、派单被重开、答复作为投递记录写进原派生链，事件留痕；
 * 选项不在给定范围内时不写入，避免记录与实际选择不符。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {AnswerService} = require("../dist/service/loop/AnswerService.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const DIRS = ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ask-answer-"));
  for (const d of DIRS) mkdirSync(join(root, ".capitalist", d), {recursive: true});
  return root;
}

function seedAsk(root, extra = {}) {
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "qa.jsonl"), [
    {
      type: "ask",
      id: "Q1",
      status: "open",
      at: new Date().toISOString(),
      text: "这一步要不要继续做",
      kind: "choice",
      options: ["继续", "停下"],
      allow_note: true,
      dispatch: "D-1",
      ...extra,
    },
  ]);
}

function seedDispatch(root) {
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"), [
    {
      id: "D-1",
      at: new Date(Date.now() - 60_000).toISOString(),
      status: "failed",
      action: "把这一节补完",
      title: "补完这一节",
      shard: "s1",
      lineage: "D-1",
    },
  ]);
}

test("答复关联派单：重开一张派单，答复写进投递记录", () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root);

  const res = AnswerService.of().answerQuestion(root, "Q1", {choice: "继续", text: "按原方案补完", by: "user"});
  assert.strictEqual(res.ok, true, res.why);
  assert.ok(res.resumed && res.resumed !== "D-1", "已结束的派单应重开一张派单");

  const rows = DispatchReadsModel.of().readDispatches(root);
  const fresh = rows.find((d) => d.id === res.resumed);
  assert.ok(fresh, "新派单已落盘");
  assert.strictEqual(fresh.status, "open");
  assert.strictEqual(fresh.lineage, "D-1", "新派单沿用原派生链");

  const directs = JsonFileUtils.of().readJsonl(join(root, ".capitalist", "ledger", "direct.jsonl"));
  assert.strictEqual(directs.length, 1, "答复作为投递记录写入");
  assert.match(String(directs[0].text), /继续/, "选项写进正文");
  assert.match(String(directs[0].text), /按原方案补完/, "补充说明写进正文");

  const answered = InboxModel.of().readInbox(root).rows.filter((r) => r.type === "answer");
  assert.strictEqual(answered.length, 1);
  assert.strictEqual(answered[0].status, "new");
  assert.strictEqual(answered[0].by, "user");

  const events = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)).filter((e) => String(e.event) === "ask_answered");
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].dispatch, res.resumed);
  assert.strictEqual(events[0].reopened, true);
});

test("选项不在范围内：拒绝写入，问题保持未裁决", () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root);

  const res = AnswerService.of().answerQuestion(root, "Q1", {choice: "再想想", by: "user"});
  assert.strictEqual(res.ok, false);
  assert.match(res.why, /选项/);
  assert.strictEqual(InboxModel.of().readInbox(root).rows.filter((r) => r.type === "answer").length, 0, "不写答复记录");
  assert.strictEqual(DispatchReadsModel.of().readDispatches(root).length, 1, "不重开派单");
});

test("自由作答没有关联派单：答复写进下一步", () => {
  const root = sandbox();
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "qa.jsonl"), [
    {type: "ask", id: "Q2", status: "open", at: new Date().toISOString(), text: "整根要不要暂停"},
  ]);
  JsonFileUtils.of().writeJson(join(root, ".capitalist", "runtime", "state.json"), {
    rev: 1,
    policy: "safe",
    goal: "x",
    next_action: ""
  });

  const res = AnswerService.of().answerQuestion(root, "Q2", {text: "先暂停", by: "user"});
  assert.strictEqual(res.ok, true, res.why);
  assert.strictEqual(res.resumed, "", "全局问题没有派单可回");
  const state = JSON.parse(readFileSync(join(root, ".capitalist", "runtime", "state.json"), "utf8"));
  assert.strictEqual(state.next_action, "先暂停", "答复写进下一步");
});
