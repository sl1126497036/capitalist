/**
 * 风格与架构机检（S1–S9、A1–A13）。
 *
 * 判据与采集脚本共用 `scripts/style-rules.js`，存量命中登记在
 * `style.baseline.json`，只减不增；基线之外的新命中判失败。
 * 文件行数上限由 `structure.test.js` 守卫，不在这里重复。
 */

const test = require("node:test");
const assert = require("node:assert");
const {readFileSync, existsSync} = require("node:fs");
const {join} = require("node:path");
const {scanSource} = require("../scripts/style-rules.js");

const PKG = join(__dirname, "..");
const SRC = join(PKG, "src");
const BASELINE_FILE = join(__dirname, "style.baseline.json");

function baseline() {
  if (!existsSync(BASELINE_FILE)) return {rules: {}};
  return JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
}

/** 条目类规则：键必须是基线子集，总数不超过基线 cap。 */
function assertEntryRule(ruleId, measured, rules, label) {
  const prev = new Set((rules[ruleId]?.entries ?? []).map((e) => e.key));
  const added = [...measured.keys()].filter((k) => !prev.has(k));
  assert.deepEqual(added, [], `${label}：基线之外新增命中：\n${added.join("\n")}`);
  assert.ok(
    measured.size <= (rules[ruleId]?.cap ?? 0),
    `${label}：实测 ${measured.size} 处，基线 cap ${rules[ruleId]?.cap ?? 0}`,
  );
}

/** 按文件计数规则：逐文件不超过基线，总数不超过 cap。 */
function assertFileCountRule(ruleId, measured, rules, label) {
  const prev = rules[ruleId]?.byFile ?? {};
  const regressed = [];
  for (const [file, count] of measured) {
    if (count > (prev[file] ?? 0)) regressed.push(`${file}: ${count} > ${prev[file] ?? 0}`);
  }
  assert.deepEqual(regressed, [], `${label}：存量计数回升：\n${regressed.join("\n")}`);
  const total = [...measured.values()].reduce((a, b) => a + b, 0);
  assert.ok(total <= (rules[ruleId]?.cap ?? 0), `${label}：实测 ${total} 处，基线 cap ${rules[ruleId]?.cap ?? 0}`);
}

/** 集合类规则：键必须是基线子集。 */
function assertSetRule(ruleId, measured, rules, label) {
  const prev = new Set((rules[ruleId]?.entries ?? []).map((e) => e.key));
  const added = [...measured.keys()].filter((k) => !prev.has(k));
  assert.deepEqual(added, [], `${label}：基线之外新增：\n${added.join("\n")}`);
}

const measured = scanSource(SRC, PKG);
const rules = baseline().rules;
const {entry, byFile, sets} = measured;

test("S1：函数超过 60 行不得新增", () => {
  assertEntryRule("S1", entry.S1, rules, "S1 超长函数");
});

test("S2：函数局部变量超过 15 个不得新增", () => {
  assertEntryRule("S2", entry.S2, rules, "S2 超量局部变量");
});

test("S3：跨文件同名导出类型不得新增", () => {
  assertSetRule("S3", sets.S3, rules, "S3 同名导出类型");
});

test("S4：模块级方法袋对象不得新增", () => {
  assertEntryRule("S4", entry.S4, rules, "S4 方法袋对象");
});

test("S5：不得往函数对象挂元数据属性", () => {
  assertEntryRule("S5", entry.S5, rules, "S5 函数属性写入");
});

test("S6：6 行以上块注释只减不增", () => {
  assertFileCountRule("S6", byFile.S6, rules, "S6 长块注释");
});

test("S7：同模块重复 import 与迟到 import 不得新增", () => {
  assertEntryRule("S7", entry.S7, rules, "S7 违规 import");
});

test("S8：蛇形局部变量只减不增", () => {
  assertFileCountRule("S8", byFile.S8, rules, "S8 蛇形局部变量");
});

test("S9：跨目录同名 basename 不得新增", () => {
  assertSetRule("S9", sets.S9, rules, "S9 同名文件");
});

test("A1：不得新增顶层 function 声明", () => {
  assertEntryRule("A1", entry.A1, rules, "A1 顶层函数");
});

test("A2：不得新增模块级可变状态", () => {
  assertEntryRule("A2", entry.A2, rules, "A2 模块级可变状态");
});

test("A3：Utils 类只允许放在 kernel/util", () => {
  assertEntryRule("A3", entry.A3, rules, "A3 工具类位置");
});

test("A4：Service、Store、Gateway 后缀必须与所在层匹配", () => {
  assertEntryRule("A4", entry.A4, rules, "A4 类后缀与层");
});

test("A5：barrel 只能是库入口", () => {
  assertEntryRule("A5", entry.A5, rules, "A5 barrel");
});

test("A6：单个类的 public 方法不得超过 12 个", () => {
  assertEntryRule("A6", entry.A6, rules, "A6 类方法过多");
});

test("A7：函数参数不得超过 4 个", () => {
  assertEntryRule("A7", entry.A7, rules, "A7 参数过多");
});

test("A8：同一静态方法名不得出现在两个工具类", () => {
  assertSetRule("A8", sets.A8, rules, "A8 工具方法重复");
});

test("A9：单类文件的文件名必须与类名一致", () => {
  assertEntryRule("A9", entry.A9, rules, "A9 文件名与类名");
});

test("A10：类内静态可写集合不得新增", () => {
  assertEntryRule("A10", entry.A10, rules, "A10 静态可变集合");
});

test("A11：非工具类不得用类级静态方法，经单例", () => {
  assertEntryRule("A11", entry.A11, rules, "A11 服务类静态方法");
});

test("A12：文件名必须是 PascalCase，不设例外", () => {
  assertEntryRule("A12", entry.A12, rules, "A12 文件名大小写");
});

test("A13：纯转发文件只能是库入口", () => {
  assertEntryRule("A13", entry.A13, rules, "A13 纯转发文件");
});
