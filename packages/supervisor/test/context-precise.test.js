const {ChatObserveService} = require("../dist/service/channel/ChatObserveService.js");
const test = require("node:test");
const assert = require("node:assert");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");

test("assistant 行：input_tokens 原样作为已用（已含缓存命中）", () => {
  const line = {
    type: "assistant",
    message: {
      role: "assistant",
      usage: {
        input_tokens: 19618,
        output_tokens: 3,
        cache_read_input_tokens: 19328,
        cache_creation_input_tokens: 0,
      },
    },
  };
  assert.equal(ChatObserveService.of().contextUsedOfAssistantMessage(line), 19618);
});

test("assistant 行：没有用量数值时返回 null，不用 0 代替", () => {
  assert.equal(ChatObserveService.of().contextUsedOfAssistantMessage(null), null);
  assert.equal(ChatObserveService.of().contextUsedOfAssistantMessage({type: "assistant"}), null);
  assert.equal(ChatObserveService.of().contextUsedOfAssistantMessage({message: null}), null);
  assert.equal(ChatObserveService.of().contextUsedOfAssistantMessage({message: {usage: null}}), null);
  assert.equal(
    ChatObserveService.of().contextUsedOfAssistantMessage({message: {usage: {input_tokens: 0, output_tokens: 0}}}),
    null,
  );
  assert.equal(ChatObserveService.of().contextUsedOfAssistantMessage({message: {usage: {input_tokens: -5}}}), null);
  assert.equal(ChatObserveService.of().contextUsedOfAssistantMessage({message: {usage: {input_tokens: "abc"}}}), null);
});

test("result 行的 usage 是会话累计值，不能当已用", () => {
  const line = {
    type: "result",
    usage: {input_tokens: 39209, cache_read_input_tokens: 19840, output_tokens: 18},
    modelUsage: {"deepseek-v4.1": {contextWindow: 300000}},
  };
  const u = ChatObserveService.of().contextUsageOfResult(line);
  assert.equal(u.used, null, "累计 usage 不能冒充当前占用");
  assert.equal(u.window, 300000, "窗口仍从 modelUsage 取");
});

test("result 行的 _meta 优先作为宿主用量数值", () => {
  const u = ChatObserveService.of().contextUsageOfResult({
    type: "result",
    _meta: {"codebuddy.ai/contextUsed": 19618},
    modelUsage: {m: {contextWindow: 300000}},
  });
  assert.equal(u.used, 19618);
  assert.equal(u.window, 300000);
});
