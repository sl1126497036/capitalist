/**
 * 问题归属：一条裁决问题算不算“独立问题”，只有一处判据。
 *
 * 判据原先分散在四处且写法不一致：接口投影与简报用 `standalone === true || (!dispatch && !shard)`，
 * 弹窗漏判分片，会话面板只看字段。记录里的 `standalone` 字段与判据重复，且写入方只有收尾复核，
 * 两处一改就会漂移，因此字段删除、判据收进 `domain/ask/AskScopeRules`。本测试固定三件事：
 *
 * 1. 判据按归属派生，不看提问方，也不看历史字段；
 * 2. 登记新问题时不再写 `standalone`；
 * 3. 接口与简报都调同一判据，不再各自重算。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync, mkdtempSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {AskScopeRules} = require("../dist/domain/ask/AskScopeRules.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {BriefModel} = require("../dist/model/message/BriefModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

const DIRS = ["inbox"];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ask-scope-"));
  for (const d of DIRS) mkdirSync(join(root, ".capitalist", d), {recursive: true});
  return root;
}

function ledgerPath(root) {
  return join(root, ".capitalist", "inbox", "qa.jsonl");
}

test("判据：既无派单也无分片才算独立问题", () => {
  const rules = AskScopeRules.of();
  assert.strictEqual(rules.isStandalone({}), true, "两边都没有归属");
  assert.strictEqual(rules.isStandalone({dispatch: "", shard: ""}), true, "空串按没有处理");
  assert.strictEqual(rules.isStandalone({dispatch: "D-1"}), false, "挂在派单上");
  assert.strictEqual(rules.isStandalone({shard: "ux-chat"}), false, "挂在分片上");
  assert.strictEqual(rules.isStandalone({dispatch: "D-1", shard: "ux-chat"}), false, "两边都有");
});

test("登记问题不再写 standalone 字段", () => {
  const root = sandbox();
  InboxModel.of().appendAsk(root, {question: "是否再补一轮？", kind: "confirm", by: "supervisor"});

  const rows = JsonFileUtils.of().readJsonl(ledgerPath(root));
  assert.strictEqual(rows.length, 1, "应写入一条问题");
  assert.ok(!("standalone" in rows[0]), `记录里仍带 standalone：${JSON.stringify(rows[0])}`);
});

test("历史记录里带 standalone 也不影响判定：挂分片的仍算非独立", () => {
  const root = sandbox();
  JsonFileUtils.of().writeJsonl(ledgerPath(root), [
    {
      type: "ask",
      status: "open",
      id: "Q1",
      at: new Date().toISOString(),
      text: "要不要停这一片",
      shard: "ux-chat",
      standalone: true
    },
  ]);

  const brief = BriefModel.of().buildBrief({root, state: {}, policy: {}, mode: "default"});
  assert.ok(brief.includes("待裁决 1 条"), `挂分片的问题应进简报：${brief}`);
});

test("历史记录里带 standalone 但无归属：算独立问题，不进简报", () => {
  const root = sandbox();
  JsonFileUtils.of().writeJsonl(ledgerPath(root), [
    {type: "ask", status: "open", id: "Q1", at: new Date().toISOString(), text: "是否补派", standalone: true},
  ]);

  const brief = BriefModel.of().buildBrief({root, state: {}, policy: {}, mode: "default"});
  assert.ok(!brief.includes("待裁决"), `独立问题不该进简报：${brief}`);
});

test("接口与简报都调同一判据，不再各自重算", () => {
  const api = readFileSync(join(PKG, "src/api/board/routes/AsksApi.ts"), "utf8");
  assert.match(api, /AskScopeRules\.of\(\)\.isStandalone\(/, "AsksApi 未调用判据");
  assert.doesNotMatch(api, /ask\.standalone/, "AsksApi 仍在读已删除的字段");

  const brief = readFileSync(join(PKG, "src/model/message/BriefModel.ts"), "utf8");
  assert.match(brief, /AskScopeRules\.of\(\)\.isStandalone\(/, "BriefModel 未调用判据");
  assert.doesNotMatch(brief, /q\.standalone/, "BriefModel 仍在读已删除的字段");

  const model = readFileSync(join(PKG, "src/model/dispatch/InboxModel.ts"), "utf8");
  assert.doesNotMatch(model, /standalone/, "InboxModel 仍留有 standalone 字段");
});
