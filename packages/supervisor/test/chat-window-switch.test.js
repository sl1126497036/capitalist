/**
 * 换窗口的状态边界。
 *
 * 引用条存的是某个会话里的消息编号：切换到其他会话或任务根后，同一编号查不到原文，
 * 引用出去只会得到一条指向别处的引用，因此必须随窗口清除。
 * 草稿、附件与已选技能不由编号标识，切换窗口后继续同一话题是常事，必须留在输入区。
 *
 * 组件行为需要运行 Vue，这里核对实现边界：清理块只改动窗口状态，不涉及输入内容。
 */

const test = require("node:test");
const assert = require("node:assert");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");

const SRC = join(__dirname, "..", "web", "src", "components", "chat-pane", "index.vue");
const src = readFileSync(SRC, "utf8");

// 按窗口身份触发的清理块：从监听键到该 watch 结束。
function windowResetBlock() {
  const at = src.indexOf("${props.root}\\u0000");
  assert.ok(at > 0, "应当按任务根与会话共同判定窗口身份");
  const end = src.indexOf("\n);", at);
  assert.ok(end > at, "窗口监听的结束括号缺失");
  return src.slice(at, end);
}

test("窗口身份包含任务根：换任务时 sel 可能同为 capitalist", () => {
  assert.match(windowResetBlock(), /\$\{props\.sel\}/, "只看任务根会漏掉会话切换");
});

test("换窗口清引用：编号换会话后查不到原文", () => {
  assert.match(windowResetBlock(), /quote\.value = null;/, "引用条必须随窗口清空");
});

test("换窗口保留输入内容：草稿、附件与已选技能不清", () => {
  const block = windowResetBlock();
  for (const keep of ["draft", "files", "pickedSkills", "attRef"]) {
    assert.ok(!block.includes(keep), `清理块不应动 ${keep}`);
  }
});
