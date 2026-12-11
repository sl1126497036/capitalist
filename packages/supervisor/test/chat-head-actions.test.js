const test = require("node:test");
const assert = require("node:assert");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");

const WEB = join(__dirname, "..", "web", "src", "components", "chat-pane");
/* 消息卡片的模板与按钮已收进 message-stream/ 子目录；头部模板仍在此文件。 */
const tpl = readFileSync(join(WEB, "template.html"), "utf8");
const msgTpl = readFileSync(join(WEB, "message-stream", "template.html"), "utf8");
const css = readFileSync(join(WEB, "styles.css"), "utf8");

test("标题行结构：暂停 / 取消 / 手动完成 排在模型名与用量格之后", () => {
  const usage = tpl.indexOf('class="urow"');
  const hold = tpl.indexOf('class="stopbtn hold"');
  const cancel = tpl.indexOf('class="stopbtn close"');
  const finish = tpl.indexOf('class="stopbtn finish"');
  assert.ok(usage > 0, "模板里应当有 .urow 用量格（指标条同款小标签 + 数值）");
  assert.ok(hold > usage, "“暂停”必须在用量格之后（行尾），不能插到中间");
  assert.ok(cancel > hold, "“取消”紧随“暂停”");
  assert.ok(finish > cancel, "“手动完成”排最后");
  assert.ok(tpl.indexOf("暂停", hold) > 0 && tpl.indexOf("取消", cancel) > 0 && tpl.indexOf("手动完成", finish) > 0, "文案保持原样");
});

test("标题行样式：动作按钮不缩，前置元素依次让位", () => {
  const block = (sel) => {
    const i = css.indexOf(sel + " {");
    assert.ok(i > 0, `样式里应当有 ${sel}`);
    return css.slice(i, css.indexOf("}", i));
  };

  /* 按钮：不缩，宽度不够时不参与压缩，它们属于“必须保留”的一组。 */
  assert.match(block(".stopbtn"), /flex:\s*0 0 auto/);

  /* 用量格的 shrink 权重远高于其他可缩项，压缩时优先显示为省略号。 */
  const usage = block(".chat.mode-worker > .chead > .urow");
  const weight = Number((usage.match(/flex-shrink:\s*(\d+)/) || [])[1]);
  assert.ok(weight >= 100, `用量串必须先让位，实际 flex-shrink=${weight}`);

  /* 模型名与验收项文字：可缩，不再把行尾按钮顶出去。 */
  for (const sel of [".chat.mode-worker > .chead > .cmwrap", ".chat.mode-worker > .chead > .ptoggle"]) {
    const rule = block(sel);
    assert.match(rule, /flex:\s*0 1 auto/, `${sel} 必须允许收缩`);
  }

  /* 监工面板的指标条与按钮排布不在该派单范围内，不得在此改为可缩。 */
  assert.match(block(".hmetrics"), /flex:\s*0 1 auto/);
});

/**
 * 引用按身份出，复制按类别出。
 *
 * 引用条上要落一个编号：消息用消息编号，派单卡用派单号（界面与提示词里都写作 `#98`）。
 * 日志分块只有 `任务号-proc-时间戳-段-块键` 或内容指纹，引用出去会在提示词里落一个体系外编号，
 * 模型还会照抄回界面，因此不给引用按钮。复制不需要身份，对话里的每条都能整段复制；
 * 工作进程的日志分块除外，每段都挂图标会把正文切成碎片。判据在 `lib/chatView.js`，
 * 模板只消费 `quotable` / `copyable`。
 */
test("引用与复制按钮：引用按身份、复制按类别，不得无条件渲染", () => {
  const buttons = [...msgTpl.matchAll(/<button\b[\s\S]*?<\/button>/g)].map((m) => m[0]);
  const quoteBtns = buttons.filter((b) => b.includes("quoteOf("));
  assert.ok(quoteBtns.length >= 2, `引用按钮应覆盖气泡与块两类卡片，实际 ${quoteBtns.length} 个`);
  for (const b of quoteBtns) {
    assert.match(b, /v-if="v\.quotable"/, `引用按钮缺少身份判据：\n${b}`);
  }

  const copyBtns = buttons.filter((b) => b.includes("复制这一段") || b.includes("复制这条"));
  assert.ok(copyBtns.length >= 2, `复制按钮应覆盖气泡与块两类卡片，实际 ${copyBtns.length} 个`);
  for (const b of copyBtns) {
    assert.match(b, /v-if="v\.copyable"/, `复制按钮缺少类别判据：\n${b}`);
  }

  /* 引擎调试全文的复制不是消息引用，保留无条件；此处只钉住该行为，避免误加判据。 */
  const dbgCopy = buttons.filter((b) => b.includes("复制引擎调试全文"));
  assert.equal(dbgCopy.length, 1, "引擎调试全文复制按钮应有且只有一个");
  assert.doesNotMatch(dbgCopy[0], /v-if="v\.(?:quotable|copyable)"/, "引擎调试卡没有消息编号，不套消息判据");
});
