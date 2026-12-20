/**
 * 裁决理由恢复：模型省略 WHY 标记行时，理由写在 DO 正文里也不能丢。
 *
 * 线上剧本创作任务根中 44 条 accept 裁决有 22 条被记成“(模型未给出理由)”，但宿主会话转录
 * 显示模型都在 `DO accept` 下一行写了完整理由，只是没有 WHY 前缀；解析器把正文收入 arg，
 * 而 accept 不使用 arg，理由因此被丢弃。此处固定兜底行为。
 */

const test = require("node:test");
const assert = require("node:assert");

const {BrainService} = require("../dist/service/judge/BrainService.js");
const {TriageService} = require("../dist/service/judge/TriageService.js");

const INPUT = {
  root: "/tmp/capitalist-triage-unused",
  msg: {id: "M-1", kind: "done", from: "W-1", dispatch: "D-1", text: "已完成并自检"},
  action: "完成某集剧本",
  failures: 0,
  live: 1,
  capacity: 3,
  recent: [],
};

/** 用给定动作替换判定通道；返回恢复函数。 */
function stubDecide(actions) {
  const brain = BrainService.of();
  const original = brain.decide;
  brain.decide = async () => ({actions, raw: "", fallback: false});
  return () => {
    delete brain.decide;
    assert.equal(brain.decide, original, "测试结束后应恢复原型方法");
  };
}

test("accept 省略 WHY 行：DO 正文作为理由，不再写占位符", async () => {
  const restore = stubDecide([{name: "accept", arg: "核对产出物齐全，六节内容与判据一致，证据充分。", why: ""}]);
  try {
    const verdict = await TriageService.of().triage(INPUT);
    assert.equal(verdict.decision, "accept");
    assert.equal(verdict.why, "核对产出物齐全，六节内容与判据一致，证据充分。");
    assert.doesNotMatch(verdict.why, /模型未给出理由/);
  } finally {
    restore();
  }
});

test("显式 WHY 存在时优先使用 WHY，不回退正文", async () => {
  const restore = stubDecide([{name: "accept", arg: "不应被采用的正文", why: "显式理由"}]);
  try {
    const verdict = await TriageService.of().triage(INPUT);
    assert.equal(verdict.why, "显式理由");
  } finally {
    restore();
  }
});

test("WHY 与正文都为空：保留占位符，不编造理由", async () => {
  const restore = stubDecide([{name: "accept", arg: "  \n ", why: ""}]);
  try {
    const verdict = await TriageService.of().triage(INPUT);
    assert.match(verdict.why, /模型未给出理由/);
  } finally {
    restore();
  }
});

test("nudge 省略 WHY：纠正文本仍走 say，理由用同一正文兜底", async () => {
  const restore = stubDecide([{name: "nudge", arg: "先改第 3 场的对白", why: ""}]);
  try {
    const verdict = await TriageService.of().triage(INPUT);
    assert.equal(verdict.decision, "nudge");
    assert.equal(verdict.say, "先改第 3 场的对白");
    assert.equal(verdict.why, "先改第 3 场的对白");
  } finally {
    restore();
  }
});

test("真实格式串联：无 WHY 标记的原始回复经解析后仍能恢复理由", async () => {
  // 与线上转录同形：DO accept 后直接写理由段落，没有 WHY 行。
  const raw = [
    "DO accept",
    "我核对了产出文件（12674 字节、136 行），三节核查齐全，6 处问题均标明位置，满足验收判据。",
  ].join("\n");
  const brain = BrainService.of();
  const original = brain.decide;
  brain.decide = async (opts) => {
    const allowed = opts.actions.map((a) => a.name);
    const askable = opts.actions.filter((a) => a.askable).map((a) => a.name);
    const parsed = BrainService.of().parseActions(raw, allowed, askable);
    return {actions: parsed.actions, raw, fallback: false};
  };
  try {
    const verdict = await TriageService.of().triage(INPUT);
    assert.equal(verdict.decision, "accept");
    assert.match(verdict.why, /12674 字节/);
    assert.doesNotMatch(verdict.why, /模型未给出理由/);
  } finally {
    delete brain.decide;
    assert.equal(brain.decide, original);
  }
});
