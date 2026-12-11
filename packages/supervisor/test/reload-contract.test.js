/**
 * 重载契约解析的单测：守卫到需求原文与边界的提取。
 *
 * 两个函数都是纯函数（仅接收 `Policy` 与派单行），不读盘，因此用例直接提供内存数据。
 * 固定以下三项：需求原文的组成与顺序、`done` 不进入需求、边界仅纳入约束句且不改写。
 */

const test = require("node:test");
const assert = require("node:assert");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {ReloadContractService} = require("../dist/service/context/ReloadContractService.js");

/** 契约解析只读 `data.context` 与 `data.env_notes.summary`，其余字段与运行无关。 */
function policyOf(context, summary) {
  return {name: "demo", data: {context, env_notes: summary === undefined ? undefined : {summary}}};
}

test("T1 需求原文：守卫 context 在前，进行中派单按记录行序在后，done 不进入", () => {
  const ctx = "工作根 D:/demo。";
  const rows = [
    {id: "D-1", status: "open", action: "改 src/a.ts"},
    {id: "D-2", status: "done", action: "改 src/b.ts"},
    {id: "D-3", status: "claimed", action: "改 src/c.ts"},
    {id: "D-4", status: "closed", action: "改 src/d.ts"},
    {id: "D-5", status: "review", action: "改 src/e.ts"},
  ];
  const reqs = ReloadContractService.of().parseRequirements(policyOf(ctx), rows);

  assert.deepEqual(
    reqs.map((r) => r.source),
    ["policy.context", "派单 D-1", "派单 D-3", "派单 D-5"],
    "首条是守卫上下文；其余按台账行序；done / closed 不进需求原文",
  );
  assert.equal(reqs[0].text, ctx, "守卫上下文逐字保存");
  assert.equal(reqs[1].text, "改 src/a.ts", "派单正文逐字保存");
});

test("T1 需求原文：守卫没有 context 时不留空条目", () => {
  const reqs = ReloadContractService.of().parseRequirements(policyOf("   "), [{
    id: "D-1",
    status: "open",
    action: "改 src/a.ts"
  }]);
  assert.deepEqual(reqs, [{source: "派单 D-1", text: "改 src/a.ts"}]);
});

test("T2 边界提取：只收约束句，保留原行序，不改写", () => {
  const ctx = ["工作根 D:/demo。", "禁止 git 写操作", "只改 src/ 下的文件", "今天先看日志"].join("\n");
  const summary = " 禁止删除文件；只改自己的分片。 ";
  const got = ReloadContractService.of().parseBoundaries(policyOf(ctx, summary));

  assert.deepEqual(
    got,
    [summary.trim(), "禁止 git 写操作", "只改 src/ 下的文件"],
    "env_notes.summary 在前，context 里的约束句按原行序在后；叙述行不纳入；原文不改写",
  );
});
