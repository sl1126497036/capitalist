/**
 * 监工消息流的去重与失败可见性。
 *
 * 判据一：对话层下发过的派单不再生成派单卡，不经对话层的派单保留一行标题。
 * 判据二：失败诊断与放弃重派的裁决出现在对话层，并归入主层。监工停手时用户需要知道原因。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {SupervisorLogService} = require("../dist/service/board/message/SupervisorLogService.js");

const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const DIRS = ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-dispatch-ref-"));
  for (const d of DIRS) mkdirSync(join(root, ".capitalist", d), {recursive: true});
  return root;
}

function writeDispatches(root, rows) {
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"), rows);
}

function writeDirectives(root, rows) {
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "ledger", "supervisor-direct.jsonl"), rows);
}

function dispatchRow(id, extra = {}) {
  return {
    id,
    at: new Date(Date.now() - 60_000).toISOString(),
    status: "open",
    action: `做事 ${id}`,
    title: `标题 ${id}`,
    ...extra,
  };
}

test("对话层建出的派单不再单独出卡，重派沿用同一链也一并省去", () => {
  const root = sandbox();
  writeDispatches(root, [
    dispatchRow("D-a", {lineage: "D-a"}),
    dispatchRow("D-b", {lineage: "D-b"}),
    dispatchRow("D-a2", {lineage: "D-a"}),
  ]);
  writeDirectives(root, [
    {
      id: "S1",
      at: new Date(Date.now() - 60_000).toISOString(),
      text: "dispatch [misc] 做事 D-a",
      action: "dispatch",
      arg: "做事 D-a",
      result: {ok: true, dispatch: "D-a"}
    },
  ]);

  const log = SupervisorLogService.of().buildSupervisorLog(root, {});
  const cards = log.messages.filter((m) => m.kind === "dispatch").map((m) => m.id);
  assert.deepStrictEqual(cards, ["D-b"], "只有不经对话层的派单保留标题行");
  const ref = log.messages.find((m) => m.id === "D-b");
  assert.strictEqual(ref.text, "标题 D-b", "标题行给标题，不给派单正文");
  assert.strictEqual(ref.dispatch, "D-b", "标题行带派单 id，供界面跳转");
});

test("失败诊断与放弃重派出现在主层，且写明原因", () => {
  const root = sandbox();
  JsonFileUtils.of().writeJsonl(LedgerModel.of().eventsPath(root), [
    {
      event: "dispatch_failure_diagnosed",
      at: new Date(Date.now() - 30_000).toISOString(),
      dispatch: "D-x",
      cause: "no_output",
      summary: "进程正常退出但没有产出",
    },
    {
      event: "retry_refused",
      at: new Date(Date.now() - 20_000).toISOString(),
      dispatch: "D-x",
      attempts: 3,
      why: "同一处连续失败，方案本身不成立",
    },
  ]);

  const log = SupervisorLogService.of().buildSupervisorLog(root, {});
  for (const name of ["dispatch_failure_diagnosed", "retry_refused"]) {
    const hit = log.messages.find((m) => m.event === name);
    assert.ok(hit, `${name} 应出现在对话层`);
    assert.strictEqual(hit.tier, "main", `${name} 归主层`);
  }
  const refused = log.messages.find((m) => m.event === "retry_refused");
  assert.match(refused.text, /不再重试/, "要说清监工已经停手");
  assert.match(refused.text, /方案本身不成立/, "要带上裁决理由");
});
