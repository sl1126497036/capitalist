const test = require("node:test");
const assert = require("node:assert");
const {resolve} = require("node:path");
const {pathToFileURL} = require("node:url");

const PKG = resolve(__dirname, "..");
/** Windows 下动态 import ESM 必须用 file:// URL，裸盘符路径会被 ESM loader 拒绝。 */
const loadRejectTail = async () => {
  const mod = await import(pathToFileURL(resolve(PKG, "web/src/lib/rejectTail.js")).href);
  return mod.rejectTail;
};

test("rejectTail：reason 优先，为空时取 detail，均为空返回空串", async () => {
  const rejectTail = await loadRejectTail();
  assert.equal(rejectTail("模型额度不足", "完整说明"), "模型额度不足");
  assert.equal(rejectTail("", "完整说明"), "完整说明", "reason 为空取 detail");
  assert.equal(rejectTail(undefined, "detail"), "detail");
  assert.equal(rejectTail("", ""), "", "两者都空不得拼出悬空尾标");
  assert.equal(rejectTail(undefined, undefined), "");
});

test("rejectTail：纯空白串视同空，不产生“被拒 ·  ”形式的尾标", async () => {
  const rejectTail = await loadRejectTail();
  assert.equal(rejectTail("   ", "detail"), "detail");
  assert.equal(rejectTail("  ", "   "), "");
});

test("sayStatus 的 rejected 分支与 stat() 同源：fmt.js 必须引用 rejectTail，不得另写一套取值顺序", async () => {
  const {readFileSync} = require("node:fs");
  const fmtSrc = readFileSync(resolve(PKG, "web/src/lib/fmt.js"), "utf8");
  /* stat() 已归入 message-stream/useStatLabel.js：判定与文案取值都在这一处。 */
  const chatSrc = readFileSync(resolve(PKG, "web/src/components/chat-pane/message-stream/useStatLabel.js"), "utf8");
  assert.ok(fmtSrc.includes("rejectTail"), "fmt.js 的 sayStatus 经 rejectTail 取值");
  assert.ok(chatSrc.includes("rejectTail"), "chat-pane stat() 的 rejected 分支经 rejectTail 取值");
  /* 两处调用都必须传入 reason / detail，漏传会导致拒因丢失。 */
  assert.match(fmtSrc, /sayStatus\(s,\s*no,\s*reason,\s*detail\)/);
  assert.match(chatSrc, /sayStatus\(v\.m\.status,\s*v\.m\.no,\s*v\.m\.reason,\s*v\.m\.detail\)/);
  assert.match(chatSrc, /rejectTail\(v\.m\.reason,\s*v\.m\.detail\)/);
});
