/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {FirstPromptService} = require("../dist/service/worker/prompts/FirstPromptService.js");
const {ResumePromptService} = require("../dist/service/worker/prompts/ResumePromptService.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-wake-"));
  RootInitModel.of().createTaskRoot({target: "唤醒测试", policySpec: "minimal", root: base});
  return base;
}

function dispatchWithTail(root, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-wake1",
    at: new Date().toISOString(),
    stage: "S0",
    shard: "a",
    action: "改 A",
    status: "done",
    ...extra,
  });
}

test("续跑提示词自包含：重发正文，并携带用户唤醒的消息", () => {
  const root = sandbox();
  const d = {
    id: "D-wake1",
    stage: "S0",
    shard: "a",
    action: "改 A\n\n【用户插话 · 只对本次派单生效】\n- 把重试间隔改成 5 秒",
  };
  const p = ResumePromptService.of().buildResumePrompt({root, target: "唤醒测试", dispatch: d});

  assert.match(p, /把重试间隔改成 5 秒/, "唤醒时的插话必须进入续跑提示词，否则续跑进程无法获知用户说了什么");
  assert.match(p, /【用户插话/, "插话标记要保留，进程据此分辨哪些是新要求");
  assert.equal(p.split("改 A").length - 1, 1, "正文要自包含地重发一次，且只一次");
  assert.match(p, /本提示词自包含/, "应明确告知进程这份提示词不依赖上一轮上下文");
  assert.match(p, /D-wake1/, "派单 id 应保留，供收尾 report 使用");
});

test("无插话时续跑提示词仍带正文，不出现空的插话段", () => {
  const root = sandbox();
  const p = ResumePromptService.of().buildResumePrompt({
    root,
    target: "唤醒测试",
    dispatch: {id: "D-wake1", stage: "S0", shard: "a", action: "改 A"},
  });
  assert.match(p, /改 A/, "无插话时正文即为全部依据，必须重发");
  assert.ok(!p.includes("本次启动前用户追加了要求"), "没有插话则不应出现插话段");
  assert.ok(!p.includes("追加了新要求"), "没有新要求则不应出现“追加了新要求”");
});

test("首次启动提示词仍带整段 action（含插话）", () => {
  const root = sandbox();
  const d = {
    id: "D-wake1",
    stage: "S0",
    shard: "a",
    action: "改 A\n\n【用户插话 · 只对本次派单生效】\n- 把重试间隔改成 5 秒",
  };
  const p = FirstPromptService.of().buildPrompt({root, target: "唤醒测试", id: "W-1", dispatch: d});
  assert.match(p, /改 A/, "首次启动没有上下文，正文必须下发");
  assert.match(p, /把重试间隔改成 5 秒/, "插话也必须下发");
});

