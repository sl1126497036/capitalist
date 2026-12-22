/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 提示词函数的单测：A 级（纯字符串）用字面量直测，B 级（读盘）用临时任务根。
 *
 * 文案本身由 `test/prompt-structure.test.js` 的块序用例与改造前的逐字核对守住，此处仅测各段的边界与结构。
 */

const test = require("node:test");
const assert = require("node:assert");

const {ACTION_TAIL_MARKERS} = require("../dist/service/worker/prompts/TailPromptService.js");
const {TailPromptService} = require("../dist/service/worker/prompts/TailPromptService.js");
const {LIMITS, BLOCKER_MARKER} = require("../dist/service/worker/prompts/BlockerPromptService.js");
const {BlockerPromptService} = require("../dist/service/worker/prompts/BlockerPromptService.js");
const {AcceptPromptService} = require("../dist/service/worker/prompts/AcceptPromptService.js");
const {CloseOutPromptService} = require("../dist/service/worker/prompts/CloseOutPromptService.js");
const {ClockUtils} = require("../dist/kernel/util/ClockUtils.js");
const {GroundingPromptService} = require("../dist/service/worker/prompts/GroundingPromptService.js");
const {BoundaryPromptService} = require("../dist/service/worker/prompts/BoundaryPromptService.js");
const {HelpPromptService} = require("../dist/service/worker/prompts/HelpPromptService.js");
const {HeadPromptService} = require("../dist/service/worker/prompts/HeadPromptService.js");
const {SkillsPromptService} = require("../dist/service/worker/prompts/SkillsPromptService.js");
const {JudgeCloseOutService} = require("../dist/service/judge/JudgeCloseOutService.js");
test("actionTail：取最靠前的标记，无标记返回空串", () => {
  const body = "正文";
  const all = `${body}${ACTION_TAIL_MARKERS.join("x")}`;
  assert.equal(TailPromptService.of().actionTail(all), all.slice(body.length));
  assert.equal(TailPromptService.of().actionTail(body), "");
});

test("actionTail：识别当前插话标题与旧版间隔号标题", () => {
  const current = "正文\n\n【用户插话，只对本次派单生效】\n- 新要求";
  assert.equal(TailPromptService.of().actionTail(current), "\n\n【用户插话，只对本次派单生效】\n- 新要求");

  const legacy = "正文\n\n【用户插话 · 只对本次派单生效】\n- 旧要求";
  assert.equal(TailPromptService.of().actionTail(legacy), "\n\n【用户插话 · 只对本次派单生效】\n- 旧要求");
});

test("actionTail：标记互相包含时不误命中", () => {
  const action = "正文\n\n【验收清单";
  assert.equal(TailPromptService.of().actionTail(action), "\n\n【验收清单");
});

test("blockerLines：无素材时给出默认句", () => {
  for (const info of [undefined, {}, {note: "  "}]) {
    const lines = BlockerPromptService.of().blockerLines(info);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].startsWith("上一轮未记录失败原因"), `实际：${lines[0]}`);
  }
});

test("blockerLines：三段合并，顺序为 retry_why → note → review_note，整段不超上限", () => {
  const text = BlockerPromptService.of().buildSkipBlocker({retry_why: "a", note: "b", review_note: "c"});
  assert.ok(text.startsWith(BLOCKER_MARKER), "卡点段以标记开头");
  assert.equal(text.split("\n")[1], "上一轮中止于：a；b；c");
  assert.ok(text.length <= LIMITS.blockerMaxChars, `卡点段 ${text.length} 字，超过上限`);
});

test("blockerLines：超长素材截断但保留下限", () => {
  const long = "字".repeat(400);
  const text = BlockerPromptService.of().buildSkipBlocker({retry_why: long, note: long, review_note: long});
  const lead = text.split("\n")[1];
  assert.ok(lead.length > "上一轮中止于：".length + 23, "截断后仍保留至少 24 字");
  assert.ok(text.length <= LIMITS.blockerMaxChars, `卡点段 ${text.length} 字，超过上限`);
});

test("blockerInfoOf / retryContextOf：字段压缩与取值", () => {
  assert.deepEqual(BlockerPromptService.of().blockerInfoOf(null), {});
  assert.deepEqual(BlockerPromptService.of().blockerInfoOf({note: " 多\n行 "}), {
    note: "多 行",
    retry_why: "",
    review_note: ""
  });
  assert.equal(BlockerPromptService.of().retryContextOf({retry_context: "  卡点 "}), "卡点");
  assert.equal(BlockerPromptService.of().retryContextOf(null), "");
});

test("buildAcceptBlock：无未通过项返回空，有则五行", () => {
  assert.deepEqual(AcceptPromptService.of().buildAcceptBlock({}), []);
  const lines = AcceptPromptService.of().buildAcceptBlock({retry_accept: "偶数行没底色"});
  assert.equal(lines.length, 5);
  assert.equal(lines[0], "");
  assert.equal(lines[2], "偶数行没底色");
});

test("buildDispatchAcceptBlock：未声明判据不占位", () => {
  assert.deepEqual(AcceptPromptService.of().buildDispatchAcceptBlock({}), []);
  const lines = AcceptPromptService.of().buildDispatchAcceptBlock({acceptance: "偶数行有底色"});
  assert.equal(lines[0], "【本派单验收判据】建单时声明，优先于下面的通用结束规则");
  assert.equal(lines[1], "偶数行有底色");
});

test("buildCloseOutRules：与判定层同一份正文", () => {
  assert.deepEqual(CloseOutPromptService.of().buildCloseOutRules(), JudgeCloseOutService.of().closeOutRules());
  assert.deepEqual(CloseOutPromptService.of().buildCloseOutRules("【四、收尾】"), JudgeCloseOutService.of().closeOutRules("【四、收尾】"));
});

test("buildGroundingBlock：标题可换，第五条固定；at 决定第 4 条措辞", () => {
  const def = GroundingPromptService.of().buildGroundingBlock();
  assert.equal(def[0], "【二、动手前先核对现状】");
  assert.equal(def.filter((l) => /^  \d\./.test(l)).length, 5);

  assert.equal(GroundingPromptService.of().buildGroundingBlock(null, "【三、动手前先核对现状】")[0], "【三、动手前先核对现状】");

  const at = "2026-11-06T00:00:00.000Z";
  const withAt = GroundingPromptService.of().buildGroundingBlock({at});
  /* 断言只出现本机时区文本，避免阅读者把 UTC ISO 字符串误读为本地时间。 */
  assert.ok(withAt.some((l) => l.includes(ClockUtils.dateTimeOf(at))));
  assert.ok(!withAt.some((l) => l.includes(at)));
  const without = GroundingPromptService.of().buildGroundingBlock({});
  assert.ok(without.some((l) => l.includes("在本派单创建之后被修改过")));
});

test("buildBoundaryBlock：brief 路径按 id 取值，编号 1–7 连续", () => {
  const lines = BoundaryPromptService.of().buildBoundaryBlock("W-1");
  assert.ok(lines[0] === "【三、边界】");
  assert.ok(lines.some((l) => l.includes(".capitalist/workers/W-1/brief.md")));
  assert.deepEqual(
    lines.filter((l) => /^  \d\./.test(l)).map((l) => /^  (\d)\./.exec(l)[1]),
    ["1", "2", "3", "4", "5", "6", "7"],
  );
});

test("buildBoundaryBlock：任务记录按纯任务号匹配，不把派发序当前缀", () => {
  const text = BoundaryPromptService.of().buildBoundaryBlock("1-1").join("\n");
  assert.ok(text.includes("任务号是 1"));
  assert.ok(text.includes("id 或 no 等于 1"));
  assert.ok(!text.includes("`任务号-` 前缀"));
});

test("buildHelpBlock：带派单号的收尾说明", () => {
  const text = HelpPromptService.of().buildHelpBlock("D-9").join("\n");
  assert.ok(text.includes("capitalist report D-9 done"));
  assert.ok(text.includes("capitalist report D-9 failed"));
  assert.ok(text.includes("--added"));
});

test("dispatchHead：分片与标题四种组合", () => {
  assert.equal(HeadPromptService.of().dispatchHead({id: "D-1", shard: "S1"}, "T"), "派单 D-1（分片 S1，标题 T）：");
  assert.equal(HeadPromptService.of().dispatchHead({id: "D-1"}, "T"), "派单 D-1（标题 T）：");
  assert.equal(HeadPromptService.of().dispatchHead({id: "D-1", shard: "S1"}, ""), "派单 D-1（分片 S1）：");
  assert.equal(HeadPromptService.of().dispatchHead({id: "D-1"}, ""), "派单 D-1：");
});

test("mentionsSkill：短名排除、整词命中、点号转义", () => {
  assert.equal(SkillsPromptService.of().mentionsSkill("abc 出现在正文", "abc"), false, "3 字名恒 false");
  assert.equal(SkillsPromptService.of().mentionsSkill("用 list 处理", "list"), true);
  assert.equal(SkillsPromptService.of().mentionsSkill("listing 不是整词", "list"), false);
  assert.equal(SkillsPromptService.of().mentionsSkill("abxcd", "ab.cd"), false, "点号不能匹配任意字符");
  assert.equal(SkillsPromptService.of().mentionsSkill("ab.cd", "ab.cd"), true);
});

test("buildSkillsBlock：临时任务根无技能时不占位", () => {
  assert.deepEqual(SkillsPromptService.of().buildSkillsBlock("/nonexistent-capitalist-root", "任意正文"), []);
});

test("findPreviousBlocker：任务根没有记录时返回 null", () => {
  assert.equal(BlockerPromptService.of().findPreviousBlocker("/nonexistent-capitalist-root", {
    id: "D-1",
    shard: "S1"
  }), null);
});
