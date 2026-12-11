const test = require("node:test");
const assert = require("node:assert");
const {readFileSync, readdirSync, statSync} = require("node:fs");
const {resolve, join} = require("node:path");

const PKG = resolve(__dirname, "..");
const WEB = resolve(PKG, "web/src");
const AppSrc = readFileSync(resolve(WEB, "App.vue"), "utf8");
const i18nSrc = readFileSync(resolve(WEB, "lib/i18n.js"), "utf8");
const chromeSrc = readFileSync(resolve(WEB, "store/chrome.js"), "utf8");
const cardsSrc = readFileSync(resolve(WEB, "store/cards.js"), "utf8");

/** 蒙版段落（模板中 v-if="busyMask" 到闭合的 div），断言仅检查该段落。 */
function maskBlock() {
  const start = AppSrc.indexOf('v-if="busyMask"');
  assert.ok(start > 0, "App.vue 里应有阻塞蒙版");
  const end = AppSrc.indexOf("</div>\n      </div>", start);
  assert.ok(end > start, "蒙版块应能截出边界");
  return AppSrc.slice(start, end);
}

/** 递归收集 web/src 下的样式与模板源码，查等待光标残留。 */
function sourceFiles(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, acc);
    else if (/\.(vue|css|html|js)$/.test(name)) acc.push(full);
  }
  return acc;
}

test("重启场景标题为“重启中…”，不再显示压缩中", () => {
  assert.ok(chromeSrc.includes('t("重启中…")'), "重启场景的标题文案");
  const block = maskBlock();
  assert.ok(block.includes("busyMask.title"), "标题取 store 的文案对象，不在模板里判定场景");
  assert.ok(!block.includes('t("压缩中")'), "蒙版标题不再复用气泡的“压缩中”");
  assert.ok(!block.includes("上下文优化中"), "旧标题“上下文优化中”不再出现");
});

test("新建会话铺整页蒙版，文案为“加载中…”", () => {
  assert.ok(cardsSrc.includes("mask: true"), "新建会话要传 mask 才铺蒙版");
  assert.ok(chromeSrc.includes('t("加载中…")'), "新建会话的标题是“加载中…”");
  assert.ok(cardsSrc.includes("store.globalBusy"), "整页蒙版挂在 globalBusy 上");
  assert.ok(maskBlock().includes("busyMask"), "模板渲染同一层蒙版");
});

test("副标题说明重启期间的暂停与自动恢复，不涉及压缩上下文", () => {
  const note = /t\("(重启期间界面暂停[^"]*)"\)/.exec(chromeSrc);
  assert.ok(note, "重启场景的副标题应使用 t() 词条");
  const text = note[1];
  assert.ok(text.includes("重启期间界面暂停"), "写明重启期间界面暂停");
  assert.ok(text.includes("自动恢复调度"), "写明完成后自动恢复调度");
  assert.ok(!/压缩|重建会话/.test(text), "不涉及压缩上下文与重建会话");
});

test("副标题给出重启失败时的处理动作", () => {
  const line = /t\("(重启期间界面暂停[^"]*)"\)/.exec(chromeSrc);
  assert.ok(line, "重启场景的副标题应使用 t() 词条");
  assert.ok(line[1].includes("capitalist supervise"), "命令行要写具体命令，不写占位符");
  assert.ok(/重新执行|重新启动/.test(line[1]), "说明未恢复时如何处置");
});

test("蒙版不使用等待光标，全站没有 wait / progress 光标残留", () => {
  const block = maskBlock();
  assert.ok(!/cursor\s*:\s*(wait|progress)/.test(block), "蒙版自身不设等待光标");
  const hits = [];
  for (const file of sourceFiles(WEB)) {
    if (/cursor\s*:\s*(wait|progress)/.test(readFileSync(file, "utf8"))) hits.push(file);
  }
  assert.deepEqual(hits, [], `这些文件仍在使用等待光标：${hits.join(", ")}`);
});

test("英文条目齐全，旧蒙版词条已移除", () => {
  assert.ok(i18nSrc.includes('"重启中…": "Restarting…"'), "标题英文条目");
  assert.ok(
    i18nSrc.includes("The UI is paused while the supervisor restarts"),
    "副标题英文条目",
  );
  assert.ok(
    !i18nSrc.includes("The chat context is near its limit. Dispatch progress is being saved"),
    "旧副标题词条不再保留",
  );
  assert.ok(!i18nSrc.includes('"上下文优化中"'), "旧标题词条不再保留");
});
