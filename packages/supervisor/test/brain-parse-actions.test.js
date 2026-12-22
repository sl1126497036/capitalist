/**
 * 判定输出的动作解析：参数可跨多行。
 *
 * 回归 `#78` / `#79`：补派正文写在 `DO gap` 之后的多行里（编号清单、完成判据、修改边界），
 * 解析只取 `DO` 行时派单正文只剩一句“把下列 N 处…只改这些文字”，工作进程拿不到清单。
 */

const test = require("node:test");
const assert = require("node:assert");

const {BrainService} = require("../dist/service/judge/BrainService.js");

const GAP_ACTIONS = ["gap", "dispatch"];

test("多行参数：清单、判据、边界都归入同一个动作", () => {
  const raw = [
    "DO gap 任务：把下列 2 处残留文案改为书面语，只改这些文字。",
    "",
    "1. `a.ts:12`：`缺省` → `默认`",
    "2. `b.ts:34`：`清掉` → `清除`",
    "",
    "完成判据：两条 grep 均无输出。",
    "修改边界：只改这两行。",
    "TITLE 改写两处残留文案",
    "WHY 上一单只清了临时文件，两处文案原样未动",
  ].join("\n");

  const parsed = BrainService.of().parseActions(raw, GAP_ACTIONS);
  assert.ok(parsed, "应解析出一个动作");
  const first = parsed.actions[0];
  assert.strictEqual(first.name, "gap");
  assert.match(first.arg, /^任务：把下列 2 处残留文案改为书面语/);
  assert.match(first.arg, /1\. `a\.ts:12`：`缺省` → `默认`/, "编号清单在参数内");
  assert.match(first.arg, /完成判据：两条 grep 均无输出。/, "完成判据在参数内");
  assert.match(first.arg, /修改边界：只改这两行。$/, "参数在 TITLE 处结束");
  assert.doesNotMatch(first.arg, /TITLE|WHY/, "标记行不混入参数");
  assert.strictEqual(first.title, "改写两处残留文案");
  assert.strictEqual(parsed.why, "上一单只清了临时文件，两处文案原样未动");
});

test("单行参数：行为与多行一致，不额外带入后续说明", () => {
  const parsed = BrainService.of().parseActions(
    ["DO nudge 先别改测试基线", "WHY 方向偏了", "以上。", "仅供参考。"].join("\n"),
    ["nudge"],
  );
  assert.ok(parsed);
  assert.strictEqual(parsed.actions.length, 1);
  assert.strictEqual(parsed.actions[0].arg, "先别改测试基线");
  assert.strictEqual(parsed.why, "方向偏了");
});

test("多个动作：各自参数独立，标题只挂紧邻的上一个", () => {
  const raw = [
    "DO dispatch 第一件事：改 A。",
    "1. 只改 A 的注释。",
    "TITLE 改 A 注释",
    "DO dispatch 第二件事：改 B。",
    "1. 只改 B 的注释。",
    "TITLE 改 B 注释",
    "WHY 两处都要改",
  ].join("\n");

  const parsed = BrainService.of().parseActions(raw, ["dispatch"]);
  assert.ok(parsed);
  assert.strictEqual(parsed.actions.length, 2);
  assert.strictEqual(parsed.actions[0].arg, "第一件事：改 A。\n1. 只改 A 的注释。");
  assert.strictEqual(parsed.actions[0].title, "改 A 注释");
  assert.strictEqual(parsed.actions[1].arg, "第二件事：改 B。\n1. 只改 B 的注释。");
  assert.strictEqual(parsed.actions[1].title, "改 B 注释");
});

test("未声明的动作：连同其续行一起丢弃，不并入上一个动作", () => {
  const raw = [
    "DO gap 正式派单的第一行。",
    "1. 第一条。",
    "DO wait 不该出现",
    "这段是 wait 的续行，不应并入 gap。",
    "WHY 说明",
  ].join("\n");

  const parsed = BrainService.of().parseActions(raw, ["gap"]);
  assert.ok(parsed);
  assert.strictEqual(parsed.actions.length, 1);
  assert.strictEqual(parsed.actions[0].arg, "正式派单的第一行。\n1. 第一条。");
});

test("问句与选项：只收集在声明了 askable 的动作上", () => {
  const raw = [
    "DO escalate 缺生产库只读凭据，任务停在这里",
    "QUESTION 这条要怎么办？",
    "OPTION 我补一份只读凭据",
    "OPTION 放弃这条派单",
    "OPTION 先跳过，改做别的",
    "TITLE 等决定",
    "WHY 缺凭据，任何做法都会卡在同一处",
  ].join("\n");

  const parsed = BrainService.of().parseActions(raw, ["escalate"], ["escalate"]);
  assert.ok(parsed);
  const first = parsed.actions[0];
  assert.strictEqual(first.name, "escalate");
  assert.strictEqual(first.ask.question, "这条要怎么办？");
  assert.deepStrictEqual(first.ask.options, ["我补一份只读凭据", "放弃这条派单", "先跳过，改做别的"]);
  assert.doesNotMatch(first.arg, /QUESTION|OPTION|TITLE|WHY/, "标记行不混入参数");
  assert.strictEqual(first.title, "等决定");
});

test("未声明 askable 的动作：问句与选项不收集", () => {
  const raw = ["DO continue 继续执行", "QUESTION 这条要怎么办？", "OPTION 补凭据", "WHY 无需干预"].join("\n");
  const parsed = BrainService.of().parseActions(raw, ["continue"], ["escalate"]);
  assert.ok(parsed);
  assert.strictEqual(parsed.actions[0].ask, undefined, "非裁决类动作不带问句");
});

test("只给选项不给问句：用参数首行顶替，选项不脱离问句存在", () => {
  const raw = ["DO escalate 缺凭据", "OPTION 补凭据", "OPTION 放弃", "WHY 缺凭据"].join("\n");
  const parsed = BrainService.of().parseActions(raw, ["escalate"], ["escalate"]);
  assert.strictEqual(parsed.actions[0].ask.question, "缺凭据");
});

test("选项去重并封顶四条", () => {
  const raw = [
    "DO escalate 缺凭据",
    "QUESTION 怎么办？",
    "OPTION 甲",
    "OPTION 乙",
    "OPTION 甲",
    "OPTION 丙",
    "OPTION 丁",
    "OPTION 戊",
    "WHY 缺凭据",
  ].join("\n");
  const parsed = BrainService.of().parseActions(raw, ["escalate"], ["escalate"]);
  assert.deepStrictEqual(parsed.actions[0].ask.options, ["甲", "乙", "丙", "丁"]);
});

test("没有可执行动作时返回 null，由调用方按通道不可用处理", () => {
  assert.strictEqual(BrainService.of().parseActions("我认为应该继续。\nWHY 没有动作行", ["gap"]), null);
});

test("多个动作各自携带紧邻的 WHY，顶层 why 与第一个动作对齐", () => {
  const raw = [
    "DO dispatch 第一件事：改 A。",
    "TITLE 改 A 注释",
    "WHY A 的注释已经过时",
    "DO dispatch 第二件事：改 B。",
    "TITLE 改 B 注释",
    "WHY B 的注释与实现不符",
  ].join("\n");

  const parsed = BrainService.of().parseActions(raw, ["dispatch"]);
  assert.ok(parsed);
  assert.strictEqual(parsed.actions.length, 2);
  assert.strictEqual(parsed.actions[0].why, "A 的注释已经过时");
  assert.strictEqual(parsed.actions[1].why, "B 的注释与实现不符");
  assert.strictEqual(parsed.why, "A 的注释已经过时");
});

test("未声明动作之后的 WHY 不回挂到上一个合法动作", () => {
  const raw = [
    "DO gap 正式派单的第一行。",
    "DO wait 不该出现",
    "WHY 属于被丢弃动作的理由",
  ].join("\n");

  const parsed = BrainService.of().parseActions(raw, ["gap"]);
  assert.ok(parsed);
  assert.strictEqual(parsed.actions.length, 1);
  assert.strictEqual(parsed.actions[0].why, "");
  assert.strictEqual(parsed.why, "");
});
