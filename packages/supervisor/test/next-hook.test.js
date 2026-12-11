/**
 * `NEXT:` 行的解析与归属：其归属取决于所在的 `DO:` 行。
 * 建单链路其余部分需落盘并调用模型，此处仅覆盖解析这一环。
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
