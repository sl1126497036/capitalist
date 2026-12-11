/**
 * 三处提示词注入的单测：工作进程提示词、监工简报、判定脑首轮。
 *
 * 判据：每处历史段不超注入预算（1200 / 1500 / 800 字），内容只含本 lane；
 * 没有摘要时该段不出现，提示词其余部分不变。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {FoldService} = require("../dist/service/context/FoldService.js");
const {HistoryBriefService} = require("../dist/service/context/HistoryBriefService.js");
const {FirstPromptService} = require("../dist/service/worker/prompts/FirstPromptService.js");
const {ResumePromptService} = require("../dist/service/worker/prompts/ResumePromptService.js");
const {ReloadCompareService} = require("../dist/service/context/ReloadCompareService.js");
const {BrainService} = require("../dist/service/judge/BrainService.js");
const T = "2026-11-26T13:00:00.000Z";

function jsonl(file, rows) {
  mkdirSync(join(file, ".."), {recursive: true});
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), "cap-history-inj-"));
  const cap = join(root, ".capitalist");
  jsonl(join(cap, "inbox", "dispatch.jsonl"), [
    {id: "19-1", at: T, action: "落地折叠", status: "done", done_at: T, note: "ALPHA-ONLY 结论"},
    {id: "19-3", at: T, action: "接入检索", status: "claimed"},
    {id: "20-1", at: T, action: "别的事", status: "done", done_at: T, note: "BETA-LEAK 结论"},
  ]);
  jsonl(join(cap, "ledger", "events.jsonl"), [
    {at: T, event: "mq_triage", kind: "mq_triage", dispatch: "19-1", decision: "DECIDE-ONLY", why: "可自行解除"},
    {at: T, event: "mq_triage", kind: "mq_triage", dispatch: "20-1", decision: "BETA-LEAK", why: ""},
    {at: T, event: "mq_triage", kind: "mq_triage", dispatch: "19-1", decision: "BRAIN-ONLY", why: ""},
    {at: T, event: "supervisor_chat_ask", kind: "supervisor_chat_ask", text: "SUP-ONLY 用户要求", from: "user"},
  ]);
  mkdirSync(join(cap, "sessions"), {recursive: true});
  for (const lane of ["capitalist-19", "capitalist-20"]) {
    writeFileSync(join(cap, "sessions", `${lane}.json`), JSON.stringify({
      base: lane,
      current: `${lane}-g1`,
      gen: 1,
      at: T
    }), "utf8");
  }
  mkdirSync(join(cap, "brain"), {recursive: true});
  writeFileSync(
    join(cap, "brain", "capitalist-brain-triage.json"),
    JSON.stringify({base: "capitalist-brain-triage", current: "capitalist-brain-triage-g1", gen: 1, at: T}),
    "utf8",
  );
  mkdirSync(join(cap, "reload"), {recursive: true});
  writeFileSync(
    join(cap, "reload", "session.json"),
    JSON.stringify({gen: 1, session_id: "capitalist-chat-wabc123-c1", workspace: "abc123", at: T}),
    "utf8",
  );
  for (const [lane, gen] of [
    ["capitalist-19", 0],
    ["capitalist-20", 0],
    ["capitalist-brain-triage", 0],
    ["capitalist-chat-wabc123", 0],
  ]) {
    const r = new FoldService(root).foldLane(lane, gen, "ctx_full");
    assert.equal(r.ok, true, `${lane} 折叠失败：${r.error}`);
  }
  return root;
}

test("工作进程提示词：历史段在预算内，只含本 lane", () => {
  const root = makeRoot();
  try {
    const dispatch = {
      id: "19-4",
      at: T,
      action: "继续接入",
      status: "open",
      shard: "19",
      lineage: "19-1",
    };
    const prompt = FirstPromptService.of().buildPrompt({root, target: "TARGET", id: "19-P1", dispatch});
    assert.match(prompt, /【历史结论】/);
    assert.match(prompt, /ALPHA-ONLY/);
    assert.ok(!prompt.includes("BETA-LEAK"), "不得注入其他 lane 的摘要");

    const section = HistoryBriefService.of().workerHistoryLines(root, "capitalist-19", 1200).join("\n");
    assert.ok(section.length <= 1200, `历史段 ${section.length} 字超过 1200`);

    // 续跑沿用会话自身的历史，不再叠加摘要：摘要仅在开启新代时注入。
    const resume = ResumePromptService.of().buildResumePrompt({root, target: "TARGET", id: "19-P1", dispatch});
    assert.ok(!resume.includes("【历史结论】"), "续跑不再重复注入摘要");
    assert.ok(!resume.includes("ALPHA-ONLY"));
    assert.ok(!resume.includes("BETA-LEAK"));
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("没有摘要时历史段不出现，提示词其余部分不变", () => {
  const fresh = mkdtempSync(join(tmpdir(), "cap-history-empty-"));
  try {
    const dispatch = {id: "19-1", at: T, action: "第一单", status: "open", shard: "19"};
    const prompt = FirstPromptService.of().buildPrompt({root: fresh, target: "TARGET", id: "19-P1", dispatch});
    assert.ok(!prompt.includes("【历史结论】"));
    assert.equal(HistoryBriefService.of().workerHistoryLines(fresh, "capitalist-19", 1200).length, 0);
  } finally {
    rmSync(fresh, {recursive: true, force: true});
  }
});

test("监工简报：历史段标题固定、预算 1500、含未完成项且不含其他 lane 的摘要正文", () => {
  const root = makeRoot();
  try {
    writeFileSync(join(root, ".capitalist", "reload", "context.md"), "# 简报\n\n## 需求原文\n需求正文\n", "utf8");
    const sec = HistoryBriefService.of().supervisorHistoryBrief(root, 1500);
    assert.ok(sec.length > 0);
    assert.ok(sec.length <= 1500, `历史段 ${sec.length} 字超过 1500`);
    assert.match(sec, /^## 历史结论/);
    assert.match(sec, /SUP-ONLY/);
    assert.match(sec, /未完成：19-3/);
    assert.ok(!sec.includes("BETA-LEAK"), "跨 lane 只取派单字段，不取摘要正文");

    const brief = ReloadCompareService.of().reloadBrief(root);
    assert.match(brief, /需求正文/);
    assert.match(brief, /## 历史结论/);
    assert.ok(brief.indexOf("## 历史结论") > brief.indexOf("需求正文"), "历史段追加在简报末尾");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("判定脑首轮：历史段与最近结论合计不超 800 字，且只含本 lane", () => {
  const root = makeRoot();
  try {
    const carry = BrainService.of().carryLines(root, "capitalist-brain-triage");
    const text = carry.join("\n");
    assert.ok(text.length > 0);
    assert.ok(text.length <= 800, `继承段 ${text.length} 字超过 800`);
    assert.match(text, /BRAIN-ONLY/);
    assert.ok(!text.includes("SUP-ONLY"));
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("预算为 0 时三处都不注入", () => {
  const root = makeRoot();
  try {
    assert.equal(HistoryBriefService.of().workerHistoryLines(root, "capitalist-19", 0).length, 0);
    assert.equal(HistoryBriefService.of().supervisorHistoryBrief(root, 0), "");
    assert.equal(HistoryBriefService.of().historyBrief(root, "capitalist-19", 0, 3), "");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
