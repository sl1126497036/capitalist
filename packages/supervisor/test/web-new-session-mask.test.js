/**
 * 新建会话的整页蒙版：从点击到结果之间必须有可见反馈。
 *
 * 换代要逐条折叠上一代，耗时以秒计；新建会话没有卡片落点，缺少这层蒙版时用户只会看到界面无响应。
 * 断言三条：请求期间显示、响应后撤除、失败同样撤除（不能把界面永久锁死）。
 */

const test = require("node:test");
const assert = require("node:assert");
const {join} = require("node:path");
const {pathToFileURL} = require("node:url");

const CARDS = pathToFileURL(join(__dirname, "..", "web", "src", "store", "cards.js")).href;

/** 最小 DOM 桩：vue 运行时装在导入期会建模板容器，本用例不渲染组件。 */
function fakeDoc() {
  return {
    documentElement: {
      setAttribute: () => {
      }, style: {}
    },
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

/** 只装 applyAction 用到的接口与提示出口。 */
function fakeStore() {
  const shown = [];
  return {
    shown,
    store: {
      postJson: async () => ({ok: true, data: {effective: "监工对话已换新会话"}}),
      load: async () => {
      },
      showToast: (text, bad) => shown.push({text, bad}),
      setNotice: (n) => shown.push({notice: n}),
      rebuildMessages: () => shown.push({rebuilt: true}),
    },
  };
}

test("新建会话：请求期间铺整页蒙版，响应后撤除", async () => {
  globalThis.document = fakeDoc();
  const {store} = fakeStore();
  const {installCards} = await import(CARDS);
  installCards(store);

  let release = () => {
  };
  store.postJson = () => new Promise((r) => {
    release = () => r({ok: true, data: {effective: "监工对话已换新会话（x）"}});
  });

  const pending = store.onNewSession();
  assert.strictEqual(store.globalBusy.value, true, "请求未返回时界面要有蒙版");
  release();
  await pending;
  assert.strictEqual(store.globalBusy.value, false, "响应后撤除");
});

test("新建会话失败也撤除蒙版，不把界面锁死", async () => {
  globalThis.document = fakeDoc();
  const {store} = fakeStore();
  const {installCards} = await import(CARDS);
  installCards(store);
  store.postJson = async () => {
    throw new Error("boom");
  };

  await assert.rejects(() => store.onNewSession(), /boom/);
  assert.strictEqual(store.globalBusy.value, false, "失败同样要撤除");
});

test("蒙版期间挡掉重复点击：再来一次直接忽略", async () => {
  globalThis.document = fakeDoc();
  const {store} = fakeStore();
  const {installCards} = await import(CARDS);
  installCards(store);
  let calls = 0;
  let release = () => {
  };
  store.postJson = () => {
    calls += 1;
    return new Promise((r) => {
      release = () => r({ok: true, data: {}});
    });
  };

  const first = store.onNewSession();
  assert.strictEqual(await store.onNewSession(), null, "蒙版期间的第二次点击不发请求");
  assert.strictEqual(calls, 1);
  release();
  await first;
});

test.after(() => {
  delete globalThis.document;
});
