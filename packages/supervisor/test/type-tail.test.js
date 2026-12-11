/**
 * 打字机换算的验收：码点切分（emoji 与代理对不被切开）、推进步长、新目标起点。
 *
 * 时序部分（定时器、跟随与收满）在 useTypeTail 里，依赖组件生命周期，不在此测；
 * 此处仅核对纯换算，动画出问题时先看这几项是否仍成立。
 *
 * 运行：node --test test/type-tail.test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const {lib, close} = require("./web-lib.cjs");

test("cpLen / cpSlice：按码点计数与截断，代理对不被切开", async () => {
  const {cpLen, cpSlice} = await lib("/src/lib/typeTail.js");
  const text = "a😀b";
  assert.strictEqual(cpLen(text), 3, "emoji 记一个码点");
  assert.strictEqual(cpSlice(text, 0), "");
  assert.strictEqual(cpSlice(text, 1), "a");
  assert.strictEqual(cpSlice(text, 2), "a😀", "不能切出半个代理对");
  assert.strictEqual(cpSlice(text, 3), text);
});

test("cpSlice：越界与非法入参退化为边界值", async () => {
  const {cpSlice, cpLen} = await lib("/src/lib/typeTail.js");
  assert.strictEqual(cpSlice("abc", 9), "abc");
  assert.strictEqual(cpSlice("abc", -4), "");
  assert.strictEqual(cpSlice("abc", 1.7), "a");
  assert.strictEqual(cpSlice(null, 2), "");
  assert.strictEqual(cpLen(""), 0);
});

test("tailStart：只打尾部窗口，短正文从头打", async () => {
  const {tailStart, TYPE_TAIL} = await lib("/src/lib/typeTail.js");
  assert.strictEqual(tailStart(0), 0);
  assert.strictEqual(tailStart(50), 0, "不足一个窗口时从头逐字");
  assert.strictEqual(tailStart(TYPE_TAIL), 0);
  assert.strictEqual(tailStart(TYPE_TAIL + 120), 120, "前缀直出，只打尾部");
});

test("typeStep：待打越多推进越快，且始终至少一个码点", async () => {
  const {typeStep} = await lib("/src/lib/typeTail.js");
  assert.strictEqual(typeStep(0), 1);
  assert.strictEqual(typeStep(1), 1);
  assert.ok(typeStep(60) > typeStep(6), "长尾推进步长大于短尾");
  assert.ok(typeStep(100_000) <= 40, "步长有上限，避免一帧跳完整段");
});

test("typeStep：整段在有限帧内推完", async () => {
  const {typeStep, cpLen} = await lib("/src/lib/typeTail.js");
  const total = cpLen("字".repeat(600));
  let shown = 0;
  let frames = 0;
  while (shown < total && frames < 500) {
    shown += typeStep(total - shown);
    frames += 1;
  }
  assert.strictEqual(shown, total);
  assert.ok(frames < 200, `600 字应在 200 帧内推完，实际 ${frames} 帧`);
});

test.after(async () => {
  await close();
});
