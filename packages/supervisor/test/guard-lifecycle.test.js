/** 权限申请生命周期：申请随所属派单结束而作废。
 *  取消任务、清空任务、收尾核对后不再阻塞任务号或下发授权窗；无派单归属的申请不受影响。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, rmSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {GuardLedgerModel} = require("../dist/model/guard/GuardLedgerModel.js");
const {GuardRequestsModel} = require("../dist/model/guard/GuardRequestsModel.js");
const {GuardJudgeService} = require("../dist/service/guard/GuardJudgeService.js");
const {GuardHoldService} = require("../dist/service/guard/GuardHoldService.js");
const {GuardDecisionService} = require("../dist/service/guard/GuardDecisionService.js");
const {GuardLifecycleService} = require("../dist/service/guard/GuardLifecycleService.js");
const {TakeoverService} = require("../dist/service/loop/TakeoverService.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

const DIRS = [
  "runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions",
  "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root",
];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-guard-lifecycle-"));
  for (const d of DIRS) mkdirSync(join(root, ".capitalist", d), {recursive: true});
  return root;
}

function dispatchFile(root) {
  return join(root, ".capitalist", "inbox", "dispatch.jsonl");
}

function seedDispatch(root, id, extra = {}) {
  const rows = JsonFileUtils.of().readJsonl(dispatchFile(root));
  rows.push({
    id,
    at: new Date(Date.now() - 60_000).toISOString(),
    status: "open",
    action: `把 ${id} 做完`,
    title: `任务 ${id}`,
    shard: "s1",
    lineage: id.split("-")[0],
    ...extra,
  });
  JsonFileUtils.of().writeJsonl(dispatchFile(root), rows);
}

function addGuard(root, dispatch, worker = "3-P1") {
  const id = GuardLedgerModel.of().newGuardId(dispatch);
  GuardLedgerModel.of().appendRequest(root, {
    id,
    at: new Date().toISOString(),
    atTs: Date.now() / 1000,
    kind: "outside",
    action: "write",
    tool: "Bash",
    command: "echo x > /tmp/outside/a.txt",
    paths: ["/tmp/outside/a.txt"],
    worker,
    dispatch,
  });
  return id;
}

function guardOf(root, id) {
  return GuardRequestsModel.of().readGuardRequests(root).find((r) => r.id === id);
}

test("取消任务：等待裁决的权限申请作废，任务号不再被阻塞", () => {
  const root = sandbox();
  try {
    seedDispatch(root, "3-1");
    const gid = addGuard(root, "3-1");
    GuardJudgeService.of().escalate(root, guardOf(root, gid), "需要用户确认");
    assert.equal(guardOf(root, gid).status, "escalated");
    assert.deepEqual([...GuardHoldService.of().blockedTaskNos(root)], [3], "等待裁决期间阻塞任务");

    const canceled = TakeoverService.of().cancelTask(root, "3-1", {reason: "用户取消", by: "user"});
    assert.ok(canceled, "取消应成功");
    assert.equal(guardOf(root, gid).status, "void", "取消后申请作废");
    assert.deepEqual([...GuardHoldService.of().blockedTaskNos(root)], [], "作废后不再阻塞任务");
    assert.deepEqual(GuardLifecycleService.of().activeEscalated(root), [], "接口不下发已作废的申请");
    assert.throws(
      () => GuardDecisionService.of().decideAsUser(root, {id: gid, verdict: "allow"}),
      /不在等待用户裁决状态/,
      "作废后不能再被用户裁决",
    );
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("终态或已清空派单的遗留申请：读取即不阻塞，收尾核对将其作废", () => {
  const root = sandbox();
  try {
    seedDispatch(root, "5-1", {status: "done"});
    const doneGid = addGuard(root, "5-1");
    const missingGid = addGuard(root, "9-1");
    // 模拟升级前遗留：已写 escalate 决定但没有随派单结束作废。
    GuardLedgerModel.of().appendDecision(root, doneGid, "escalate", "supervisor", "遗留等待");
    GuardLedgerModel.of().appendDecision(root, missingGid, "escalate", "supervisor", "遗留等待");

    assert.equal(guardOf(root, doneGid).status, "escalated");
    assert.equal(guardOf(root, missingGid).status, "escalated");
    assert.deepEqual([...GuardHoldService.of().blockedTaskNos(root)], [], "终态与已清空派单不能再阻塞任务");
    assert.deepEqual(GuardLifecycleService.of().activeEscalated(root), [], "接口不下发失效申请");
    assert.equal(GuardHoldService.of().escalatedForDispatch(root, "5-1"), undefined);

    const lines = [];
    const closed = GuardLifecycleService.of().sweep(root, (line) => lines.push(line));
    assert.equal(closed, 2);
    assert.equal(guardOf(root, doneGid).status, "void");
    assert.equal(guardOf(root, missingGid).status, "void");
    assert.equal(lines.length, 1, "有实际作废时才输出说明");
    assert.equal(GuardLifecycleService.of().sweep(root, () => {}), 0, "重复核对不重复写记录");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("终态派单的未裁决 open 申请：收尾核对一并作废", () => {
  const root = sandbox();
  try {
    seedDispatch(root, "7-1", {status: "done"});
    const gid = addGuard(root, "7-1");
    assert.equal(guardOf(root, gid).status, "open");
    assert.equal(GuardLifecycleService.of().sweep(root, () => {}), 1);
    assert.equal(guardOf(root, gid).status, "void");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("终态派单升级：直接作废，不进入用户裁决队列", () => {
  const root = sandbox();
  try {
    seedDispatch(root, "8-1", {status: "done"});
    const gid = addGuard(root, "8-1");
    GuardJudgeService.of().escalate(root, guardOf(root, gid), "需要用户确认");
    assert.equal(guardOf(root, gid).status, "void");
    assert.deepEqual(GuardLifecycleService.of().activeEscalated(root), []);
    assert.deepEqual([...GuardHoldService.of().blockedTaskNos(root)], []);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("清空任务：按范围作废与全部作废，只处理等待用户裁决的申请", () => {
  const root = sandbox();
  try {
    seedDispatch(root, "10-1");
    seedDispatch(root, "10-2");
    const a = addGuard(root, "10-1");
    const b = addGuard(root, "10-2");
    GuardJudgeService.of().escalate(root, guardOf(root, a), "需要用户确认");
    GuardJudgeService.of().escalate(root, guardOf(root, b), "需要用户确认");

    assert.equal(GuardLifecycleService.of().closeEscalated(root, ["10-1"], "看板清空：派单已移进归档"), 1);
    assert.equal(guardOf(root, a).status, "void");
    assert.equal(guardOf(root, b).status, "escalated", "范围外申请不受影响");

    assert.equal(GuardLifecycleService.of().closeAll(root, "看板清空：任务已清空"), 1);
    assert.equal(guardOf(root, b).status, "void");
    assert.equal(GuardLifecycleService.of().closeAll(root, "重复清空"), 0);
    assert.deepEqual(GuardLifecycleService.of().activeEscalated(root), []);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
