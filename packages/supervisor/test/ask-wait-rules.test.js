const test = require("node:test");
const assert = require("node:assert");

const {AskWaitRules} = require("../dist/domain/ask/AskWaitRules.js");

const rules = AskWaitRules.of();

function ask(extra = {}) {
  return {type: "ask", id: "Q1", status: "open", to: "supervisor", ...extra};
}

test("区分监工受理、转用户和问题关闭", () => {
  assert.equal(rules.snapshot([ask()], "Q1").state, "waiting_supervisor");
  assert.equal(rules.snapshot([ask({to: "user"})], "Q1").state, "waiting_user");
  assert.equal(rules.snapshot([ask({status: "superseded"})], "Q1").state, "closed");
});

test("读取已落地的监工答复结论与正文", () => {
  const snapshot = rules.snapshot(
    [
      ask(),
      {type: "answer", qid: "Q1", status: "new", text: "按方案 B 继续", outcome: "instruct"},
    ],
    "Q1",
  );
  assert.equal(snapshot.state, "answered");
  assert.equal(snapshot.outcome, "instruct");
  assert.equal(snapshot.answerText, "按方案 B 继续");
});
