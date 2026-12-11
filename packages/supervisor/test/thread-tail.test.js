/**
 * 会话增量推流的比对规则：什么算取数、什么算续打、什么不发帧。
 *
 * 帧的发送与投影取数在服务端按 500ms 节拍跑，这里只核对纯比对部分——
 * 一度出过「工具结果返回却不刷新」的漏推，判据写错就会再犯。
 *
 * 运行：node --test test/thread-tail.test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const {ThreadTailService} = require(path.join(__dirname, "..", "dist", "service", "board", "message", "ThreadTailService.js"));

const {sigOf, tailStepOf} = ThreadTailService.of();

const msg = (id, text, extra = {}) => ({id, role: "worker", kind: "output", text, ...extra});

test("tailStepOf：没有前序时不发帧", () => {
  assert.strictEqual(tailStepOf(null, sigOf(3, msg("a", "你好"))), "");
});

test("tailStepOf：完全没变不发帧", () => {
  const prev = sigOf(3, msg("a", "你好"));
  assert.strictEqual(tailStepOf(prev, sigOf(3, msg("a", "你好"))), "");
});

test("tailStepOf：正文变长发 tail，前端续打", () => {
  const prev = sigOf(3, msg("a", "你好"));
  assert.strictEqual(tailStepOf(prev, sigOf(3, msg("a", "你好，我"))), "tail");
});

test("tailStepOf：条数增加说明多了消息，取数", () => {
  const prev = sigOf(3, msg("a", "你好"));
  assert.strictEqual(tailStepOf(prev, sigOf(4, msg("a", "你好"))), "change");
});

test("tailStepOf：末条换人取数，不用续打顶替", () => {
  const prev = sigOf(3, msg("a", "你好"));
  assert.strictEqual(tailStepOf(prev, sigOf(3, msg("b", "你好"))), "change");
});

test("tailStepOf：正文回退（日志重写）取数", () => {
  const prev = sigOf(3, msg("a", "你好，我是"));
  assert.strictEqual(tailStepOf(prev, sigOf(3, msg("a", "你好"))), "change");
});

test("tailStepOf：正文没变而工具结果返回，仍要取数", () => {
  const prev = sigOf(3, msg("a", "调用完成", {kind: "tool", result: ""}));
  const next = sigOf(3, msg("a", "调用完成", {kind: "tool", result: "退出码 0，共 12 行输出"}));
  assert.strictEqual(tailStepOf(prev, next), "change");
});

test("sigOf：正文长度单独计，其余字段只计整体长度", () => {
  const a = sigOf(2, msg("a", "abc", {status: "running"}));
  assert.strictEqual(a.text, 3);
  assert.ok(a.aux > 0, "旁路字段合成长度必须计入");
  assert.strictEqual(sigOf(2, msg("a", "abcd", {status: "running"})).aux, a.aux, "正文变长不影响旁路指纹");
});
