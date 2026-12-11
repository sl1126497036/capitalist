/**
 * `NEXT:` 行的解析与归属：写在哪个 `DO:` 行下面，就属于哪一个派单。
 * 建单链路其余部分要落盘、要模型，这里只守住解析这一环。
 */
const test = require("node:test");
const assert = require("node:assert");
const {ParseReplyService} = require("../dist/service/channel/ParseReplyService.js");
test("NEXT: review 归属上方的 DO 行", () => {
  const reply = ParseReplyService.of().parseReply([
    "DO: dispatch 汇总本批结果",
    "TITLE: 汇总",
    "NEXT: review",
    "",
    "DO: dispatch 另一件事",
  ].join("\n"));
  const [first, second] = reply.acts;
  assert.equal(ParseReplyService.of().treeDirectiveFields(first).next, "review");
  assert.equal(ParseReplyService.of().treeDirectiveFields(second).next, undefined);
});

test("NEXT: none 与未写等价", () => {
  const reply = ParseReplyService.of().parseReply("DO: dispatch 照常收尾\nNEXT: none\n");
  assert.equal(ParseReplyService.of().treeDirectiveFields(reply.acts[0]).next, undefined);
});
