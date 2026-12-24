/**
 * 打字机的时序规则：首屏不重播、同会话的新消息才逐字、滚离底部立即给全文。
 *
 * 这几类问题都出现过——切进程后把末条旧正文重播一遍、气泡整段显示出来、切回来又重打一遍——
 * 因此用可控定时器驱动同步逻辑，而不依赖人工在界面上目测。
 *
 * 运行：node --test test/type-tail-flow.test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const {lib, close} = require("./web-lib.cjs");

// 取 SSR 加载器可读取的 ESM 构建；`vue` 的裸标识在此处会被误判为 CJS 内联而失败。
const VUE = "/node_modules/vue/dist/vue.runtime.esm-bundler.js";

// useTypeTail 使用 window.setInterval：改为可手动推进的表，由测试自行决定“过了几帧”。
// 清定时器用的是全局 clearInterval，两处都要指向同一张表，否则表里的项永远删不掉。
const timers = new Map();
const clock = {
  setInterval: (fn) => {
    timers.set(fn, fn);
    return fn;
  },
  clearInterval: (fn) => timers.delete(fn),
};
globalThis.window = {setInterval: clock.setInterval, clearInterval: clock.clearInterval};
globalThis.setInterval = clock.setInterval;
globalThis.clearInterval = clock.clearInterval;

const FRAME_LIMIT = 400;

// 组合式函数在组件外调用时 onUnmounted 无从挂载，Vue 会对每条用例告警一次；此处仅忽略该告警。
const warn = console.warn;
console.warn = (...args) => {
  if (String(args[0]).includes("onUnmounted is called")) return;
  warn(...args);
};

/** 推进若干帧，直到定时器清空（或到达上限）。 */
function pump(frames = 60) {
  for (let i = 0; i < frames; i += 1) {
    if (!timers.size) return;
    for (const fn of [...timers.keys()]) fn();
  }
  assert.ok(timers.size <= FRAME_LIMIT, "定时器应当在有限帧内清空");
}

/**
 * 搭一个打字机：view / booting / follow / 末条目标 / 本屏编号。
 *
 * 传入本屏全部行的编号：打字机按这份编号建立基线，与末条能否逐字无关。
 */
async function mount({view = "r|a", booting = false, follow = true, target = null, ids = []} = {}) {
  const vue = await lib(VUE);
  const {useTypeTail} = await lib("/src/components/chat-pane/message-stream/useTypeTail.js");
  const state = {
    view: vue.ref(view),
    booting: vue.ref(booting),
    follow: vue.ref(follow),
    target: vue.ref(target),
    ids: vue.ref(ids),
  };
  const tail = useTypeTail({
    ...state, onGrow: () => {
    }
  });
  return {vue, ...state, ...tail};
}

test("首屏是历史：整段显示，不逐字", async () => {
  const t0 = {id: "110-proc-1-out-1", text: "历史上的一段正文"};
  const {vue, booting, target, ids, typedOf, typingOf} = await mount({booting: true, target: t0});
  const row = {m: {id: "110-proc-1-out-1", text: "历史上的一段正文"}};

  await vue.nextTick();
  assert.strictEqual(typingOf(row), false, "首份数据未落地时不做逐字动画");

  booting.value = false;
  ids.value = [t0.id];
  await vue.nextTick();
  assert.strictEqual(typingOf(row), false, "历史整段显示");
  assert.strictEqual(typedOf(row), "历史上的一段正文");
  assert.strictEqual(timers.size, 0, "不应起定时器");
  timers.clear();
});

test("首屏末尾为本人发言：回复到达后逐字，不被误判为历史", async () => {
  const {vue, booting, target, ids, typedOf, typingOf} = await mount({booting: true});
  // 首屏最后一条为当前用户刚发出的消息，不可逐字，打字目标为空。
  booting.value = false;
  ids.value = ["110-U2S-1"];
  await vue.nextTick();
  assert.strictEqual(timers.size, 0, "首屏就绪即对齐，不启动定时器");

  const text = "监工的答复正文";
  const row = {m: {id: "110-S2U-1", text}};
  ids.value = ["110-U2S-1", "110-S2U-1"];
  target.value = {id: "110-S2U-1", text};
  await vue.nextTick();
  assert.strictEqual(typingOf(row), true, "随后的回复要逐字，不能整段显示");
  assert.ok(typedOf(row).length < text.length, "首帧不应整段到位");
  pump();
  assert.strictEqual(typedOf(row), text);
  timers.clear();
});

test("同会话的新消息：从尾部起打，打完给全文", async () => {
  const {vue, target, ids, typedOf, typingOf} = await mount({target: {id: "110-proc-1-out-1", text: "旧的一段"}});
  ids.value = ["110-proc-1-out-1"];
  try {
    await vue.nextTick();
    const text = "新来的一段回复，要逐字出现";
    const row = {m: {id: "110-W2S-9", text}};
    ids.value = ["110-proc-1-out-1", "110-W2S-9"];
    target.value = {id: "110-W2S-9", text};
    await vue.nextTick();
    assert.strictEqual(typingOf(row), true, "新消息应当逐字");
    assert.ok(typedOf(row).length < text.length, "开始时只露出一部分");

    pump();
    assert.strictEqual(typedOf(row), text, "打完即全文");
    assert.strictEqual(typingOf(row), false);
  } finally {
    timers.clear();
  }
});

test("换会话：新会话的末条旧消息不重播", async () => {
  const {vue, booting, target, ids, view, typedOf, typingOf} = await mount({
    target: {id: "110-W2S-1", text: "旧会话的末条"},
    ids: ["110-W2S-1"],
  });
  try {
    await vue.nextTick();
    pump();
    assert.strictEqual(typedOf({m: {id: "110-W2S-1", text: "旧会话的末条"}}), "旧会话的末条");

    // 切换到另一个进程：会话键变化、首份消息仍进行中中，末条改为该进程的旧正文。
    view.value = "r|b";
    booting.value = true;
    target.value = null;
    ids.value = [];
    await vue.nextTick();
    const other = "另一个进程的末条旧正文";
    target.value = {id: "111-W2S-7", text: other};
    ids.value = ["111-W2S-7"];
    await vue.nextTick();
    booting.value = false;
    await vue.nextTick();
    assert.strictEqual(typingOf({m: {id: "111-W2S-7", text: other}}), false, "切过来看到的旧消息不应重播");
    assert.strictEqual(typedOf({m: {id: "111-W2S-7", text: other}}), other, "整段显示");
    assert.strictEqual(timers.size, 0);
  } finally {
    timers.clear();
  }
});

test("切回来：缓冲已清空、未进入加载态，末条历史不重播", async () => {
  // 真实链路：切换栏位先清空缓冲（msgPending 不置真），取数返回后才补上整屏。
  const {vue, target, ids, view, typedOf, typingOf} = await mount({
    view: "r|capitalist",
    target: {id: "SC-1", text: "旧监工消息"},
    ids: ["SC-1"],
  });
  try {
    await vue.nextTick();
    assert.strictEqual(typingOf({m: {id: "SC-1", text: "旧监工消息"}}), false, "首屏历史整段");

    // 切到进程：缓冲被清空，这一屏是空的。
    view.value = "r|152-P1";
    target.value = null;
    ids.value = [];
    await vue.nextTick();

    // 取数返回，末条是历史派单卡正文。
    const text = "调度指令：插队派单 对当前工作区相对提交 7bf191b 的 13 个改动文件逐文件通读";
    const row = {m: {id: "SC-2", text}};
    target.value = {id: "SC-2", text};
    ids.value = ["SC-2"];
    await vue.nextTick();
    assert.strictEqual(typingOf(row), false, "切回来看到的末条是历史，不应重打");
    assert.strictEqual(typedOf(row), text, "整段显示");
    assert.strictEqual(timers.size, 0, "不应起定时器");
  } finally {
    timers.clear();
  }
});

test("全窗重取同一屏：打过的消息不再重来", async () => {
  const {vue, target, ids, typedOf, typingOf} = await mount({target: {id: "110-W2S-1", text: "上一段"}});
  ids.value = ["110-W2S-1"];
  try {
    await vue.nextTick();
    const text = "这一段要打完";
    const row = {m: {id: "110-W2S-2", text}};
    ids.value = ["110-W2S-1", "110-W2S-2"];
    target.value = {id: "110-W2S-2", text};
    await vue.nextTick();
    pump();
    assert.strictEqual(typedOf(row), text);

    // 监工流按时间窗整段重取：编号不变，数组是新的一份。
    ids.value = ["110-W2S-1", "110-W2S-2"];
    target.value = {id: "110-W2S-2", text};
    await vue.nextTick();
    assert.strictEqual(typingOf(row), false, "重取同一屏不打第二遍");
    assert.strictEqual(timers.size, 0);
  } finally {
    timers.clear();
  }
});

test("同编号交接：实时正文落成后接着打，不回到尾部重来", async () => {
  const {vue, target, ids, typedOf, typingOf} = await mount({target: {id: "110-proc-1-out-1", text: "旧的一段"}});
  ids.value = ["110-proc-1-out-1"];
  try {
    await vue.nextTick();
    // 首帧只给出编号与前两个字，正文还在路上。
    ids.value = ["110-proc-1-out-1", "110-W2S-9"];
    target.value = {id: "110-W2S-9", text: "先说"};
    await vue.nextTick();
    pump();
    assert.strictEqual(typedOf({m: {id: "110-W2S-9", text: "先说"}}), "先说");

    // 落成的消息用同一个编号：光标停在第 2 个码点，接在后面续打。
    const text = "先说要办的三件事。" + "补".repeat(320);
    target.value = {id: "110-W2S-9", text};
    await vue.nextTick();
    const typed = typedOf({m: {id: "110-W2S-9", text}});
    assert.ok(typed.startsWith("先说"), "从上次停下的位置续打");
    assert.ok(Array.from(typed).length < 100, "没有退回 300 字前缀重来");

    pump();
    assert.strictEqual(typedOf({m: {id: "110-W2S-9", text}}), text, "打完即全文");
    assert.strictEqual(typingOf({m: {id: "110-W2S-9", text}}), false);
  } finally {
    timers.clear();
  }
});

test("末行换成不可逐字的卡片后，下一条新正文仍逐字", async () => {
  // 监工看板的常见次序：正文、裁决卡/申报卡、下一条正文。卡片不可逐字，
  // 但基线不能因此作废，否则随后到达的总结会被误判为首屏整段显示。
  const {vue, target, ids, typedOf, typingOf} = await mount({target: {id: "S0-S2U-1", text: "上一段监工正文"}});
  ids.value = ["S0-S2U-1"];
  try {
    await vue.nextTick();

    ids.value = ["S0-S2U-1", "153-W2S-9"];
    target.value = null;
    await vue.nextTick();

    const text = "本次记录累计 33 条派单，其中完成 15 条、失败 8 条、取消 10 条。";
    const row = {m: {id: "S0-S2U-2", text}};
    ids.value = ["S0-S2U-1", "153-W2S-9", "S0-S2U-2"];
    target.value = {id: "S0-S2U-2", text};
    await vue.nextTick();
    assert.strictEqual(typingOf(row), true, "卡片之后的总结要逐字");
    pump();
    assert.strictEqual(typedOf(row), text);
    assert.strictEqual(typingOf(row), false);
  } finally {
    timers.clear();
  }
});

test("滚离底部：正在打的那条立刻给全文", async () => {
  const {vue, target, ids, follow, typedOf, typingOf} = await mount({
    target: {
      id: "110-proc-1-out-1",
      text: "旧的一段"
    }
  });
  ids.value = ["110-proc-1-out-1"];
  try {
    await vue.nextTick();
    const text = "一段正在生成的长正文".repeat(20);
    ids.value = ["110-proc-1-out-1", "110-W2S-9"];
    target.value = {id: "110-W2S-9", text};
    await vue.nextTick();
    const row = {m: {id: "110-W2S-9", text}};
    assert.strictEqual(typingOf(row), true);

    follow.value = false;
    await vue.nextTick();
    assert.strictEqual(typingOf(row), false, "读者已滚离底部，不再逐字");
    assert.strictEqual(typedOf(row), text);
  } finally {
    timers.clear();
  }
});

test.after(async () => {
  await close();
});
