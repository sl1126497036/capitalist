/**
 * 答复结论的纯判定：结论词表、追问上限、待落地答复的筛选。
 *
 * 这三条决定答复落到哪一步，规则错一处就会把用户的答复送到不该去的地方，单独测。
 */

const test = require("node:test");
const assert = require("node:assert");

const {AskAnswerRules, ANSWER_OUTCOME} = require("../dist/domain/ask/AskAnswerRules.js");

test("结论词表：只认三种结论，其他名字一律丢弃", () => {
  const r = AskAnswerRules.of();
  assert.strictEqual(r.outcomeOf("discard"), ANSWER_OUTCOME.discard);
  assert.strictEqual(r.outcomeOf(" instruct "), ANSWER_OUTCOME.instruct);
  assert.strictEqual(r.outcomeOf("wait"), ANSWER_OUTCOME.wait);
  assert.strictEqual(r.outcomeOf("requeue"), null, "旧动作名不再有效");
  assert.strictEqual(r.outcomeOf(""), null);
});

test("追问上限：同一派单最多追问两次", () => {
  const r = AskAnswerRules.of();
  assert.strictEqual(r.canWait(0), true, "首次答复可以追问");
  assert.strictEqual(r.canWait(1), true, "第二次追问");
  assert.strictEqual(r.canWait(2), false, "到上限后按送达落地");
});

test("待落地答复：每个问题只取最新一条，已落地的排除", () => {
  const rows = [
    {type: "ask", id: "Q1", status: "answered"},
    {type: "answer", qid: "Q1", status: "superseded", text: "旧的", at_ts: 1},
    {type: "answer", qid: "Q1", status: "new", text: "新的", by: "user", choice: "继续", at_ts: 2},
    {type: "answer", qid: "Q2", status: "new", text: "已落地", outcome: "discard", at_ts: 3},
  ];
  const pending = AskAnswerRules.of().pendingOf(rows);
  assert.deepStrictEqual(pending.map((x) => x.qid), ["Q1"], "只留最新一条且未落地的");
  assert.strictEqual(pending[0].text, "新的");
  assert.strictEqual(pending[0].by, "user");
  assert.strictEqual(pending[0].choice, "继续");
});
