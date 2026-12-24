/** 调度层与对话层的提示词结构：任务说明规范只注入有派单动作的通道，对话层规则覆盖依赖、质量验收与附件标注。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {BrainService} = require("../dist/service/judge/BrainService.js");
const {SupervisorPolicyService} = require("../dist/service/board/chat/SupervisorPolicyService.js");
const {TREE_PROMPT_LINES} = require("../dist/service/board/chat/TreePromptText.js");

function tmpRoot(tag) {
  return mkdtempSync(join(tmpdir(), `capitalist-briefrules-${tag}-`));
}

function promptOf(root, taskBrief, first = true) {
  const opts = {
    root,
    question: "该派单是否已覆盖用户要求？",
    facts: ["派单 D1 已完成"],
    actions: [
      {name: "complete", desc: "已完成"},
      {name: "gap", desc: "有缺口"},
    ],
    session: "capitalist-brain-test",
    ...(taskBrief ? {taskBrief: true} : {}),
  };
  return BrainService.of().buildPrompt(opts, first, []);
}

test("判定提示词：无派单动作的通道只含通用要求，不注入任务说明规范", () => {
  const text = promptOf(tmpRoot("plain"), false);
  assert.ok(text.includes("【判定要求】"));
  assert.ok(text.includes("验收涉及质量、效果等判断时，须核对产出物本身"));
  assert.ok(text.includes("确需核查时只做少量、快速的必要检查"));
  assert.ok(text.includes("先判断事项归属再选动作"));
  assert.ok(text.includes("会话按任务号隔离并由系统自动续接"));
  assert.ok(!text.includes("【任务说明规范】"), "验收、提问等通道不应收到任务说明规范");
  assert.ok(!text.includes("派单前逐项提取用户给出的约束"));
});

test("判定提示词：taskBrief 通道注入完整任务说明规范", () => {
  const text = promptOf(tmpRoot("brief"), true);
  assert.ok(text.includes("【任务说明规范】"));
  for (const needle of [
    "先阅读并充分理解用户提供的材料（skill、任务描述及相关上下文）",
    "无法理解时先向用户提问或弃权",
    "先后顺序及依赖关系由调度层处理，不写入任务正文",
    "代码、专有名词与既有标识符除外",
    "派单前逐项提取用户给出的约束",
    "不得以“报告中写明自评结论”“产出文件存在”“生成流程可重复执行”作为质量达标的判据",
    "不得在任务正文中授权工作进程自行选择方案路线",
    "派单标题写在参数下一行的 TITLE 行",
  ]) {
    assert.ok(text.includes(needle), `缺少规则：${needle}`);
  }
  for (const crossLayer of [
    "先结束或重开该派单",
    "同批同类派单",
    "重开前先确认原任务的阻塞原因",
    "先派调研任务",
    "建立依赖",
    "[附件]",
  ]) {
    assert.ok(!text.includes(crossLayer), `任务说明规范不应混入调度或附件规则：${crossLayer}`);
  }
  assert.ok(!text.includes("不得为核实琐碎事实反复执行只读命令"), "不再使用含糊的“琐碎事实”表述");
});

test("判定提示词：首轮声明以本轮规范为准，次轮沿用说明按 taskBrief 区分", () => {
  const firstPlain = promptOf(tmpRoot("first-plain"), false, true);
  assert.ok(firstPlain.includes("以下为当前生效的判定要求；会话历史中如保留旧版规则，以本轮内容为准。"));
  assert.ok(!firstPlain.includes("任务说明规范"));
  const firstBrief = promptOf(tmpRoot("first-brief"), true, true);
  assert.ok(firstBrief.includes("以下为当前生效的判定要求与任务说明规范；会话历史中如保留旧版规则，以本轮内容为准。"));
  const plain = promptOf(tmpRoot("next-plain"), false, false);
  assert.ok(plain.includes("判定要求沿用本会话首轮内容。"));
  assert.ok(!plain.includes("任务说明规范"));
  const brief = promptOf(tmpRoot("next-brief"), true, false);
  assert.ok(brief.includes("判定要求及任务说明规范沿用本会话首轮内容。"));
});

test("对话层策略：依赖、验收标准、返工归属与验收口径均已写入，树规则不重复", () => {
  const p = SupervisorPolicyService.of().supervisorPolicy({shots: [], viaSupervisor: false});
  for (const needle of [
    "下游任务所需的方法或验证对象来自某份尚未完成的产出（如方案调研、评估结论） -> 同样建立父子依赖。",
    "用户明确给出的阶段顺序（先……再……）优先于并行原则，不得以并行安排为由调整。",
    "用户提出质量、效果或对比要求时，ACCEPTANCE 须写成可独立复核的达标条件",
    "用户明确限定的方法约束、禁止事项与质量基线属于需求，须写入正文。",
    "正文引用非本条消息附带的已有图片时，须用 `ATT: <编号>` 标注对应图片",
    "判断产出是否达到派单要求时，须核对产出物本身，不得只比对报告文字与派单要求是否一致；",
    "用户已指出的缺陷，同批同类产出应一并核查。",
    "【未达标返工】用户指出产出未达到目标、要求更换方法或调整验收标准的，不按补充处理",
    "先结束或重开该派单并给出新的验收判据",
    "正文不得授权工作进程自行选择方案路线",
    "路线尚未确定时，先派调研任务，待调研完成后再派实施类派单。",
  ]) {
    assert.ok(p.includes(needle), `对话层策略缺少：${needle}`);
  }
  assert.equal(
    p.split("下游任务所需的方法或验证对象来自某份尚未完成的产出").length - 1,
    1,
    "方法来源依赖规则在树提示词与动作要求中各写一遍会重复",
  );
  assert.equal(
    p.split("用户明确给出的阶段顺序（先……再……）优先于并行原则").length - 1,
    1,
    "阶段顺序优先规则不得在树提示词与动作要求中重复",
  );
});

test("建树提示词：方法或验证对象未定属于产出依赖，用户明示阶段顺序优先于并行", () => {
  const text = TREE_PROMPT_LINES.join("\n");
  assert.ok(text.includes("下游任务所需的方法或验证对象来自某份尚未完成的产出（如方案调研、评估结论） -> 同样建立父子依赖。"));
  assert.ok(text.includes("用户明确给出的阶段顺序（先……再……）优先于并行原则，不得以并行安排为由调整。"));
});