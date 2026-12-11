/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 上下文重载要留在消息流里。
 *
 * 压缩只在状态气泡上出现一瞬（重载往往不到一秒），错过了就只剩“一直没响应”。
 * 因此重载必须落一条可回看的消息：换了几代、折叠掉多少字、哪些条目被跳过或待复验。
 */

const test = require("node:test");
const assert = require("node:assert");

const {MessageSnapshotService, FEED_EVENTS} = require("../dist/service/board/message/MessageSnapshotService.js");

const S = MessageSnapshotService.of();

test("重载进消息流白名单", () => {
  assert.ok(FEED_EVENTS.has("supervisor_reload"), "重载要能在消息流里查到");
});

test("重载文案给出代次、触发原因与折叠前后字数", () => {
  const text = S.describeEvent({
    event: "supervisor_reload",
    gen: 3,
    trigger: "context_overflow",
    before_chars: 1200,
    after_chars: 800,
    skip: 4,
    reverify: 2,
    pending: 1,
  });
  assert.match(text, /第 3 代/);
  assert.match(text, /context_overflow/);
  assert.match(text, /折叠 1200 → 800 字/);
  assert.match(text, /跳过 4/);
  assert.match(text, /待复验 2/);
  assert.match(text, /继续 1/);
});

test("没有折叠去向时不写空段", () => {
  const text = S.describeEvent({
    event: "supervisor_reload",
    gen: 2,
    before_chars: 100,
    after_chars: 100,
    skip: 0,
    reverify: 0,
    pending: 0,
  });
  assert.match(text, /第 2 代/);
  assert.ok(!text.includes("、，"), "没有去向时不留空标点");
  assert.ok(!text.includes("跳过 0"), "零条目不写");
});
