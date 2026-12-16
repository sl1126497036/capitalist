/** 给人看的时刻必须是本地时间。 */

const test = require("node:test");
const assert = require("node:assert");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {ClockUtils} = require("../dist/kernel/util/ClockUtils.js");

/* 用本地时区构造期望值，测试本身不绑定跑在哪个时区（CI 可能是 UTC）。 */
function localExpect(date) {
  const p2 = (n) => String(n).padStart(2, "0");
  return {
    clock: `${p2(date.getHours())}:${p2(date.getMinutes())}:${p2(date.getSeconds())}`,
    hhmm: `${p2(date.getHours())}:${p2(date.getMinutes())}`,
  };
}

test("ISO 字符串转成本地钟点，而不是 UTC 钟点", () => {
  const iso = "2026-11-04T12:20:32.918Z";
  const d = new Date(iso);
  const want = localExpect(d);
  assert.strictEqual(ClockUtils.clockOf(iso), want.clock);
  /* 关键断言：只要本机不在 UTC，就不该等于 UTC 钟点。 */
  if (d.getTimezoneOffset() !== 0) {
    assert.notStrictEqual(ClockUtils.clockOf(iso), "12:20:32", "仍为 UTC 钟点，与未修改时相同");
  }
});

test("两位补零：个位数小时/分/秒也要有前导零", () => {
  const d = new Date(2026, 0, 2, 3, 4, 5); // 本地时间 03:04:05
  assert.strictEqual(ClockUtils.clockOf(d.toISOString()), "03:04:05");
});

test("dateTimeOf 给出本机时区的完整时刻，不带 ISO 的 T 与 Z", () => {
  const iso = "2026-11-04T12:20:32.918Z";
  const d = new Date(iso);
  const p2 = (n) => String(n).padStart(2, "0");
  const want = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  assert.strictEqual(ClockUtils.dateTimeOf(iso), want);
  assert.ok(!ClockUtils.dateTimeOf(iso).includes("T"), "不得残留 ISO 分隔符");
  assert.strictEqual(ClockUtils.dateTimeOf(""), "");
  assert.strictEqual(ClockUtils.dateTimeOf("不是时间"), "");
});

test("毫秒数与秒级时间戳都能解析，0 与负数视为未设置", () => {
  const iso = "2026-11-04T12:20:32.918Z";
  const ms = Date.parse(iso);
  assert.strictEqual(ClockUtils.dateTimeOf(ms), ClockUtils.dateTimeOf(iso), "毫秒数");
  assert.strictEqual(ClockUtils.dateTimeOf(String(ms)), ClockUtils.dateTimeOf(iso), "毫秒数字串");
  assert.strictEqual(ClockUtils.dateTimeOf(Math.floor(ms / 1000)), ClockUtils.dateTimeOf(iso), "秒级时间戳");
  /* 0 不能解析为 1970 年：未设置的字段返回空串，由调用方显示“未记录”。 */
  assert.strictEqual(ClockUtils.dateTimeOf(0), "");
  assert.strictEqual(ClockUtils.dateTimeOf("0"), "");
  assert.strictEqual(ClockUtils.dateTimeOf(-5), "");
});

test("hhmmOf 只给到分钟", () => {
  const d = new Date(2026, 5, 1, 9, 7, 45);
  assert.strictEqual(ClockUtils.hhmmOf(d.toISOString()), "09:07");
});

test("空值与非法值返回空串，不抛异常、不虚构时间", () => {
  assert.strictEqual(ClockUtils.clockOf(""), "");
  assert.strictEqual(ClockUtils.clockOf(null), "");
  assert.strictEqual(ClockUtils.clockOf(undefined), "");
  assert.strictEqual(ClockUtils.clockOf("不是时间"), "");
  assert.strictEqual(ClockUtils.hhmmOf(""), "");
});
