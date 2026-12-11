/**
 * 浏览器适配层的验收：存储不可用时的退化行为与 JSON 兜底。
 * 上层组件只经这一层访问 localStorage，故“无法读取时按无值处理、写入失败不抛错”必须固定。
 *
 * 运行：node --test test/web-platform.test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const {join} = require("node:path");
const {pathToFileURL} = require("node:url");

const STORAGE = pathToFileURL(join(__dirname, "..", "web", "src", "platform", "storage.js")).href;
const THEME = pathToFileURL(join(__dirname, "..", "web", "src", "platform", "theme.js")).href;

/** 用内存表模拟 localStorage；`broken` 为真时每个方法都抛，模拟隐私模式。 */
function fakeStorage(broken) {
  const map = new Map();
  const boom = () => {
    throw new Error("denied");
  };
  globalThis.localStorage = {
    getItem: (k) => (broken ? boom() : map.has(k) ? map.get(k) : null),
    setItem: (k, v) => (broken ? boom() : map.set(k, String(v))),
    removeItem: (k) => (broken ? boom() : map.delete(k)),
  };
  return map;
}

test("readStored / writeStored：正常读写，缺失返回空串", async () => {
  fakeStorage(false);
  const {readStored, writeStored} = await import(STORAGE);
  assert.strictEqual(readStored("x"), "");
  writeStored("x", 12);
  assert.strictEqual(readStored("x"), "12");
});

test("removeStored：删除后回到空串", async () => {
  fakeStorage(false);
  const {readStored, writeStored, removeStored} = await import(STORAGE);
  writeStored("y", "1");
  removeStored("y");
  assert.strictEqual(readStored("y"), "");
});

test("readJson：缺失、坏 JSON、写的是 null 都回落默认值", async () => {
  const map = fakeStorage(false);
  const {readJson, writeJson} = await import(STORAGE);
  assert.deepStrictEqual(readJson("j", {a: 1}), {a: 1}, "缺失即默认值");
  writeJson("j", {b: 2});
  assert.deepStrictEqual(readJson("j", {}), {b: 2});
  map.set("j", "{坏");
  assert.deepStrictEqual(readJson("j", {c: 3}), {c: 3}, "坏 JSON 不抛");
  map.set("j", "null");
  assert.deepStrictEqual(readJson("j", {d: 4}), {d: 4}, "null 视为没有值");
});

test("存储不可用时一律不抛错：读返空、写丢弃", async () => {
  fakeStorage(true);
  const {readStored, writeStored, removeStored, readJson, writeJson} = await import(STORAGE);
  assert.strictEqual(readStored("k"), "");
  assert.deepStrictEqual(readJson("k", {keep: true}), {keep: true});
  assert.doesNotThrow(() => writeStored("k", "v"));
  assert.doesNotThrow(() => writeJson("k", {a: 1}));
  assert.doesNotThrow(() => removeStored("k"));
});

test("writeJson：值不可序列化时静默放弃，不写入部分内容", async () => {
  const map = fakeStorage(false);
  const {writeJson} = await import(STORAGE);
  const loop = {};
  loop.self = loop;
  writeJson("l", loop);
  assert.ok(!map.has("l"));
});

/*
 * 主题：刷新后要按存储恢复。`?theme=` 只作预览，非法取值不得压过存储。
 * 这两条固定的是「有无明确值」的语义：归一函数返回空串，调用方才能继续往下一档回落。
 */
/** 最小 DOM 桩：vue 运行时装在导入期会建模板容器，主题只碰 documentElement 与 style。 */
function fakeDoc(attrs) {
  return {
    documentElement: {setAttribute: (k, v) => attrs.set(k, v), style: {}},
    createElement: () => ({
      style: {}, setAttribute: () => {
      }, appendChild: () => {
      }
    }),
    createTextNode: () => ({}),
    createComment: () => ({}),
    querySelector: () => null,
    addEventListener: () => {
    },
  };
}

async function themeModule(tag, {stored = "", search = ""} = {}) {
  const map = fakeStorage(false);
  if (stored) map.set("capitalist.theme", stored);
  const attrs = new Map();
  globalThis.document = fakeDoc(attrs);
  globalThis.location = {search};
  const mod = await import(THEME + "?case=" + tag);
  return {mod, attrs, map};
}

test("刷新后主题按存储恢复，不被默认值覆盖", async () => {
  const {mod, attrs} = await themeModule("restore", {stored: "cyan"});
  mod.initTheme();
  assert.strictEqual(attrs.get("data-theme"), "cyan");
  assert.strictEqual(mod.themeId.value, "cyan");
});

test("主题：没有存储值时用默认；选择后立即持久化", async () => {
  const {mod, attrs, map} = await themeModule("fresh");
  mod.initTheme();
  assert.strictEqual(attrs.get("data-theme"), "mist");
  /* 启动不改写存储：预览与刷新都不该替用户做选择。 */
  assert.strictEqual(map.has("capitalist.theme"), false);

  mod.setTheme("dawn");
  assert.strictEqual(attrs.get("data-theme"), "dawn");
  assert.strictEqual(map.get("capitalist.theme"), "dawn");
});

test("主题：?theme= 优先于存储，非法取值回落存储", async () => {
  const preview = await themeModule("preview", {stored: "cyan", search: "?theme=dawn"});
  preview.mod.initTheme();
  assert.strictEqual(preview.attrs.get("data-theme"), "dawn");

  const invalid = await themeModule("invalid", {stored: "cyan", search: "?theme=nope"});
  invalid.mod.initTheme();
  assert.strictEqual(invalid.attrs.get("data-theme"), "cyan", "非法预览值不能把主题打回默认");
});

test.after(() => {
  delete globalThis.localStorage;
  delete globalThis.document;
  delete globalThis.location;
});
