/** 调度层提示词的总目标恒定注入：换代后不靠上一代折叠摘要保留任务目标。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {BrainService} = require("../dist/service/judge/BrainService.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");

function tmpRoot(tag) {
  return mkdtempSync(join(tmpdir(), `capitalist-braingoal-${tag}-`));
}

function promptOf(root) {
  const opts = {
    root,
    question: "该派单失败后是否重试？",
    facts: ["派单 D1 已失败 1 次"],
    actions: [
      {name: "wait", desc: "等待"},
      {name: "retry", desc: "重试"},
    ],
    session: "capitalist-brain-test",
  };
  // buildPrompt 是私有组装方法；测试为 JS，直接绑定 dist 内部实现做结构断言。
  return BrainService.of().buildPrompt(opts, true, []);
}

test("调度层提示词：有总目标时恒定注入且位于待判定事项之前", () => {
  const root = tmpRoot("on");
  RootInitModel.of().createTaskRoot({target: "交付监工多会话上下文设计与改造", policySpec: "minimal", root});
  const text = promptOf(root);
  assert.ok(text.includes("【任务总目标】"), "应渲染总目标块");
  assert.ok(text.includes("交付监工多会话上下文设计与改造"), "总目标原文应进入判定提示词");
  assert.ok(
    text.indexOf("【任务总目标】") < text.indexOf("【待判定事项】"),
    "总目标应在待判定事项之前，先给全局锚点",
  );
});

test("调度层提示词：无任务状态时不渲染总目标块且不抛错", () => {
  const root = tmpRoot("off");
  const text = promptOf(root);
  assert.ok(!text.includes("【任务总目标】"), "缺 state 时不应出现空标题");
  assert.ok(text.includes("【待判定事项】"), "其余结构照常组装");
});

test("调度层提示词：超长总目标截断并给出标记", () => {
  const root = tmpRoot("long");
  const longTarget = "目标".repeat(1500);
  RootInitModel.of().createTaskRoot({target: longTarget, policySpec: "minimal", root});
  const text = promptOf(root);
  assert.ok(text.includes("【任务总目标】"));
  assert.ok(text.includes("（总目标超长，已截断）"), "应标注截断");
  assert.ok(!text.includes(longTarget), "完整超长原文不应整体进入提示词");
});
