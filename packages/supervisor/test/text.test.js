/**
 * kernel 文本与尾读入口的单元测试。
 *
 * 只打 `core/tail.ts` 与 `core/text.ts`，不依赖台账：每个用例自建临时文件。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, writeFileSync, rmSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {TailUtils} = require("../dist/kernel/util/TailUtils.js");
const {TextUtils} = require("../dist/kernel/util/TextUtils.js");
const DIR = mkdtempSync(join(tmpdir(), "capitalist-text-"));
process.on("exit", () => rmSync(DIR, {recursive: true, force: true}));

let seq = 0;

/** 写一份临时文件，返回路径。 */
function fileOf(content, encoding) {
  seq += 1;
  const file = join(DIR, `case-${seq}.log`);
  writeFileSync(file, content, encoding === undefined ? "utf8" : encoding);
  return file;
}

/* ---------- 尾读三入口 ---------- */

test("尾读 1：文件不存在时三者返回空值，不抛", () => {
  const missing = join(DIR, "no-such-file.log");
  assert.strictEqual(TailUtils.of().tailBytes(missing, 1024), "");
  assert.deepStrictEqual(TailUtils.of().tailLines(missing, 10), []);
  assert.deepStrictEqual(TailUtils.of().tailJsonRows(missing, 10), []);
});

test("尾读 2：空文件时三者返回空值", () => {
  const file = fileOf("");
  assert.strictEqual(TailUtils.of().tailBytes(file, 1024), "");
  assert.deepStrictEqual(TailUtils.of().tailLines(file, 10), []);
  assert.deepStrictEqual(TailUtils.of().tailJsonRows(file, 10), []);
  assert.strictEqual(TailUtils.of().tailBytes(file, 0), "");
  assert.strictEqual(TailUtils.of().tailBytes(file, -1), "");
});

test("尾读 3：窗口大于文件时返回全文，行数组等于全文按行切分", () => {
  const text = "第一行\n第二行\n第三行";
  const file = fileOf(text);
  assert.strictEqual(TailUtils.of().tailBytes(file, 4096), text);
  assert.deepStrictEqual(TailUtils.of().tailLines(file, Number.POSITIVE_INFINITY, 4096), text.split("\n"));
});

test("尾读 4：起点落在汉字中间时首字符不是替换符，首行被丢弃", () => {
  const lines = Array.from({length: 60}, (_, i) => `第${i}行内容`);
  const text = lines.join("\n");
  const file = fileOf(text);
  /* 40 字节的窗口必然落在某个汉字中间，且不在行首。 */
  const got = TailUtils.of().tailBytes(file, 40);
  assert.ok(got.length > 0);
  assert.strictEqual(got.includes("\uFFFD"), false, "不应出现 U+FFFD");
  const first = got.split("\n")[0];
  assert.ok(lines.includes(first), `首行应是完整的一行，实际 ${JSON.stringify(first)}`);
  assert.strictEqual(`${first}\n` + got.split("\n").slice(1).join("\n"), text.slice(text.indexOf(first)));
});

test("尾读 5：起点正好在行首时不丢首行", () => {
  const lines = ["alpha-0000", "bravo-0001", "charlie-02", "delta-0003"];
  const text = lines.join("\n");
  const startAt = text.indexOf(lines[2]);
  const file = fileOf(text);
  const want = Buffer.byteLength(text.slice(startAt));
  assert.strictEqual(TailUtils.of().tailBytes(file, want), text.slice(startAt));
});

test("尾读 6：CRLF 日志的每条行尾不带 \\r", () => {
  const file = fileOf("a\r\nb\r\nc");
  assert.deepStrictEqual(TailUtils.of().tailLines(file, Number.POSITIVE_INFINITY, 4096), ["a", "b", "c"]);
});

test("尾读 7：tailLines 保留空行，tailJsonRows 跳过空行", () => {
  const file = fileOf("a\n\nb\n");
  assert.deepStrictEqual(TailUtils.of().tailLines(file, Number.POSITIVE_INFINITY, 4096), ["a", "", "b", ""]);
  const jsonl = fileOf('{"n":1}\n\n{"n":2}\n');
  assert.deepStrictEqual(TailUtils.of().tailJsonRows(jsonl, 10), [{n: 1}, {n: 2}]);
});

test("尾读 8：maxLines 的 0 / 1 / Infinity 边界", () => {
  const file = fileOf("a\nb\nc");
  assert.deepStrictEqual(TailUtils.of().tailLines(file, 0), []);
  assert.deepStrictEqual(TailUtils.of().tailLines(file, -3), []);
  assert.deepStrictEqual(TailUtils.of().tailLines(file, 1), ["c"]);
  assert.deepStrictEqual(TailUtils.of().tailLines(file, Number.POSITIVE_INFINITY), ["a", "b", "c"]);
});

test("尾读 9：JSONL 尾部坏行跳过，maxRows 给最近 N 条成功记录", () => {
  const file = fileOf('{"n":1}\nNOT JSON\n{"n":2}\n{"n":3}\n{"bad":\n');
  assert.deepStrictEqual(TailUtils.of().tailJsonRows(file, Number.POSITIVE_INFINITY), [{n: 1}, {n: 2}, {n: 3}]);
  assert.deepStrictEqual(TailUtils.of().tailJsonRows(file, 2), [{n: 2}, {n: 3}]);
  assert.deepStrictEqual(TailUtils.of().tailJsonRows(file, 0), []);
});

test("尾读 10：末尾无换行的完整 JSON 行仍被解析，截断的半行被跳过", () => {
  const complete = fileOf('{"n":1}\n{"n":2}');
  assert.deepStrictEqual(TailUtils.of().tailJsonRows(complete, Number.POSITIVE_INFINITY), [{n: 1}, {n: 2}]);
  const half = fileOf('{"n":1}\n{"n":');
  assert.deepStrictEqual(TailUtils.of().tailJsonRows(half, Number.POSITIVE_INFINITY), [{n: 1}]);
});

test("尾读 11：超长行，窗口落在行中间时无完整行可返回", () => {
  const file = fileOf("x".repeat(5000));
  assert.strictEqual(TailUtils.of().tailBytes(file, 1000), "");
  assert.deepStrictEqual(TailUtils.of().tailLines(file, 10, 1000), []);
});

test("尾读 12：超长行，只保留长行之后的完整行，长行本身不被截半", () => {
  const text = `${"x".repeat(5000)}\ntail-1\ntail-2\n`;
  const file = fileOf(text);
  assert.deepStrictEqual(TailUtils.of().tailLines(file, 10, 100), ["tail-1", "tail-2", ""]);
  /* 窗口覆盖整段时，长行原样保留。 */
  assert.deepStrictEqual(TailUtils.of().tailLines(file, 2, 8192), ["tail-2", ""]);
});

/* ---------- oneLine ---------- */

test("oneLine 11：多行、制表、全角空格都折叠为一个半角空格", () => {
  assert.strictEqual(TextUtils.oneLine("a\nb\tc\u3000d  e "), "a b c d e");
  assert.strictEqual(TextUtils.oneLine("  多行\r\n文本  "), "多行 文本");
  assert.strictEqual(TextUtils.oneLine(null), "");
  assert.strictEqual(TextUtils.oneLine(undefined), "");
});

test("oneLine 12：count 模式结果长度等于 max，末字符是省略号", () => {
  const got = TextUtils.oneLine("abcdefgh", 4);
  assert.strictEqual(got, "abc…");
  assert.strictEqual(Array.from(got).length, 4);
  assert.strictEqual(got.endsWith("…"), true);
});

test("oneLine 13：free 模式结果长度为 max + 1", () => {
  const got = TextUtils.oneLine("abcdefgh", 4, {ellipsis: "free"});
  assert.strictEqual(got, "abcd…");
  assert.strictEqual(Array.from(got).length, 5);
});

test("oneLine 14：码点切分，emoji 不被切半", () => {
  const got = TextUtils.oneLine("😀😀😀😀😀", 3);
  assert.strictEqual(got, "😀😀…");
  assert.strictEqual(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(got), false);
  assert.strictEqual(/[\uDC00-\uDFFF]/.test("😀😀") === true, true);
  /* UTF-16 长度超上限、码点数不超上限时不视为超长，不补省略号。 */
  assert.strictEqual(TextUtils.oneLine("😀😀", 3), "😀😀");
  assert.strictEqual(TextUtils.oneLine("😀😀😀", 3, {ellipsis: "free"}), "😀😀😀");
});

test("oneLine 15：max 的 0 与 Infinity 边界", () => {
  assert.strictEqual(TextUtils.oneLine("  a  b  ", 0), "");
  assert.strictEqual(TextUtils.oneLine("  a \n b  ", Number.POSITIVE_INFINITY), "a b");
  assert.strictEqual(TextUtils.oneLine("abc", 3), "abc");
});

/* ---------- errText ---------- */

test("errText 16：非 Error 入参与 null/undefined", () => {
  assert.strictEqual(TextUtils.errText(new Error("boom")), "boom");
  assert.strictEqual(TextUtils.errText("raw text"), "raw text");
  assert.strictEqual(TextUtils.errText(null), "");
  assert.strictEqual(TextUtils.errText(undefined), "");
  assert.strictEqual(TextUtils.errText(42), "42");
  assert.strictEqual(TextUtils.errText({}), "[object Object]");
  assert.strictEqual(TextUtils.errText(""), "");
});

test("errText 17：message 为空时退到 name", () => {
  assert.strictEqual(TextUtils.errText(new Error("")), "Error");
  assert.strictEqual(TextUtils.errText(new TypeError("")), "TypeError");
});

test("errText 18：超长按码点截断，默认上限 300", () => {
  const long = TextUtils.errText("汉".repeat(400));
  assert.strictEqual(Array.from(long).length, 300);
  assert.strictEqual(long.endsWith("…"), true);
  const ten = TextUtils.errText(new Error("0123456789abcdef"), 10);
  assert.strictEqual(Array.from(ten).length, 10);
  assert.strictEqual(ten, "012345678…");
  assert.strictEqual(TextUtils.errText("任意长度", 0), "");
  /* 码点数不超上限时原样返回，不因 UTF-16 长度多一倍而补省略号。 */
  assert.strictEqual(TextUtils.errText("😀😀", 3), "😀😀");
});

test("errText 19：组合 TextUtils.oneLine(TextUtils.errText(err)) 得到一行", () => {
  assert.strictEqual(TextUtils.oneLine(TextUtils.errText(new Error("a\nb\nc"))), "a b c");
});
