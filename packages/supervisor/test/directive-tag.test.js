/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 指令正文的分类标签。
 *
 * 派单侧依据该标签决定使用哪条工作进程会话，展示侧从正文中去掉该标签。两边必须用同一份规则：
 * 各写一份判断会导致“派单正文干净、界面仍显示 [supervisor-copy]”。
 */

const test = require("node:test");
const assert = require("node:assert");

const {DirectiveRefRules} = require("../dist/model/rules/DirectiveRefRules.js");
const {MessageRenderService} = require("../dist/service/board/message/MessageRenderService.js");
test("带标签的正文被拆成标签与正文", () => {
  assert.deepStrictEqual(DirectiveRefRules.of().splitDirectiveTag("[supervisor-copy] 检查文案"), {
    tag: "supervisor-copy",
    body: "检查文案",
  });
});

test("多行正文与方括号后无空格都能拆", () => {
  assert.deepStrictEqual(DirectiveRefRules.of().splitDirectiveTag("[fix-abc123]\n第一行\n第二行"), {
    tag: "fix-abc123",
    body: "第一行\n第二行",
  });
});

test("没有标签时原样返回，正文一个字不动", () => {
  const text = "  直接把这段改掉  ";
  assert.deepStrictEqual(DirectiveRefRules.of().splitDirectiveTag(text), {tag: "", body: text});
});

test("超长方括号不算标签（上限 24 字）", () => {
  const text = `[${"x".repeat(30)}] 正文`;
  assert.deepStrictEqual(DirectiveRefRules.of().splitDirectiveTag(text), {tag: "", body: text});
});

test("方括号跨行不算标签", () => {
  const text = "[第一行\n第二行] 正文";
  assert.deepStrictEqual(DirectiveRefRules.of().splitDirectiveTag(text), {tag: "", body: text});
});

test("指令答复不把标签当正文显示", () => {
  const out = MessageRenderService.of().cmdReceiptText({
    action: "dispatch",
    urgent: true,
    arg: "[supervisor-copy] 检查工作区中文",
    ok: true,
    detail: "",
    reason: "",
  });
  assert.ok(!out.includes("[supervisor-copy]"), `答复里不该出现标签：${out}`);
  assert.ok(out.includes("检查工作区中文"), "正文要留下");
  assert.ok(out.includes("插队派单"), "动作名照旧翻译");
});
