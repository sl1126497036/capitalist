/**
 * 新会话确认框的“重建任务根”选项：勾选后把旧产物归档并重建任务根。
 *
 * 重点验证三点：归档时间戳在打开弹窗时生成且与提示一致；勾选后才携带重建参数；未勾选时行为保持不变。
 */

const test = require("node:test");
const assert = require("node:assert");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {pathToFileURL} = require("node:url");

const WEB = join(__dirname, "..", "web", "src");
const STAMP = pathToFileURL(join(WEB, "lib", "stamp.js")).href;

const barSrc = readFileSync(join(WEB, "components", "metric-bar", "index.vue"), "utf8");
const barTpl = readFileSync(join(WEB, "components", "metric-bar", "template.html"), "utf8");
const cardsSrc = readFileSync(join(WEB, "store", "cards.js"), "utf8");
const chromeSrc = readFileSync(join(WEB, "store", "chrome.js"), "utf8");
const i18nSrc = readFileSync(join(WEB, "lib", "i18n.js"), "utf8");

test("归档时间戳：月日时分各两位", async () => {
  const {archiveStamp} = await import(STAMP);
  assert.equal(archiveStamp(new Date(2026, 11, 14, 20, 27)), "12142027");
  assert.equal(archiveStamp(new Date(2026, 0, 5, 9, 3)), "01050903", "个位数补零");
});

test("确认框渲染勾选项与说明，勾选状态由组件持有", () => {
  assert.ok(barTpl.includes("confirmAsk.option"), "选项块只在有 option 时渲染");
  assert.ok(/v-model="askRebuild"/.test(barTpl), "勾选状态绑定到组件的 ref");
  assert.ok(barTpl.includes("confirmAsk.option.label"), "选项名来自确认框对象");
  assert.ok(barTpl.includes("confirmAsk.option.hint"), "提示文案来自确认框对象");
});

test("时间戳在打开弹窗时生成一次，提示中的目录名与传给后端的值一致", () => {
  const open = barSrc.slice(barSrc.indexOf("function newSession()"), barSrc.indexOf("const count ="));
  assert.ok(open.includes("archiveStamp()"), "打开确认框时取当前时间");
  assert.ok(open.includes("旧数据归档到 .capitalist_{stamp}"), "提示中展示即将使用的归档目录名");
  assert.ok(open.includes("{stamp}"), "时间戳通过变量传入词条，不硬编码到文案中");
  assert.ok(/rebuild:\s*true,\s*stamp/.test(open), "确认时传递同一个时间戳");
  assert.ok(open.includes("emit(\"new-session\")"), "未勾选时事件不带参数");
});

test("每次打开确认框时勾选项均重置", () => {
  const open = barSrc.slice(barSrc.indexOf("function newSession()"), barSrc.indexOf("const count ="));
  assert.ok(/askRebuild\.value\s*=\s*false/.test(open), "打开时重置，不沿用上一次勾选");
});

test("勾选后执行重建：请求带 rebuild 与 stamp，蒙版说明重建而非换会话", () => {
  const fn = cardsSrc.slice(cardsSrc.indexOf("function onNewSession"), cardsSrc.indexOf("function onClearCard"));
  assert.ok(fn.includes("rebuild: true, stamp"), "请求体带时间戳");
  assert.ok(fn.includes("正在重建任务根，完成后自动恢复。"), "整页蒙版副标题说明重建");
  assert.ok(fn.includes("capitalist:restarting"), "监工退出时显示重启蒙版");
  assert.ok(fn.includes("重建失败"), "失败时显示重建失败，而非新建失败");
});

test("不勾选时行为不变：空请求体、重建消息缓冲", () => {
  const fn = cardsSrc.slice(cardsSrc.indexOf("function onNewSession"), cardsSrc.indexOf("function onClearCard"));
  assert.ok(fn.includes(": {}"), "未勾选时请求体为空对象，动作与原来一致");
  assert.ok(fn.includes("store.rebuildMessages()"), "仍重建消息缓冲");
  assert.ok(/maskNote:\s*rebuild \?/.test(fn), "只有重建才有自定义蒙版文案");
});

test("整页蒙版副标题优先使用当前动作传入的说明", () => {
  assert.ok(chromeSrc.includes("store.busyNote.value"), "chrome 读取当前动作的副标题");
  assert.ok(chromeSrc.includes("正在新建会话，任务与产物不受影响。"), "缺省时仍用新建会话的说明");
});

test("英文词条齐全", () => {
  assert.ok(i18nSrc.includes('"重建任务根": "Rebuild task root"'));
  assert.ok(
    i18nSrc.includes("Rebuild restores the task root to defaults while keeping the target and guard"),
    "选项说明有译文",
  );
  assert.ok(i18nSrc.includes('"重建失败": "Rebuild failed"'));
  assert.ok(i18nSrc.includes('"正在重建任务根，完成后自动恢复。"'), "蒙版副标题有译文");
});