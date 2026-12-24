/**
 * 权限通道单通道化。
 *
 * 判据：权限申请转用户裁决只写权限记录、只走授权确认窗，绝不登记提问；
 * 等待期间由权限通道自行挂起派单并阻塞同任务后续派单，用户裁决后解除挂起并唤醒；
 * 同一申请只能裁决一次，避免重复向工作进程投递指令。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, rmSync, existsSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {GuardLedgerModel} = require("../dist/model/guard/GuardLedgerModel.js");
const {GuardRequestsModel} = require("../dist/model/guard/GuardRequestsModel.js");
const {GuardJudgeService} = require("../dist/service/guard/GuardJudgeService.js");
const {GuardDecisionService} = require("../dist/service/guard/GuardDecisionService.js");
const {GuardHoldService} = require("../dist/service/guard/GuardHoldService.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {DirectivesModel} = require("../dist/model/dispatch/DirectivesModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {SlotPlanningService} = require("../dist/service/loop/phases/scheduling/SlotPlanningService.js");
const {WorkerLaunchService} = require("../dist/service/loop/phases/scheduling/WorkerLaunchService.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

const DIRS = [
  "runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions",
  "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root",
];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-guard-channel-"));
  for (const d of DIRS) mkdirSync(join(root, ".capitalist", d), {recursive: true});
  return root;
}

function seedDispatch(root, id, extra = {}) {
  const rows = JsonFileUtils.of().readJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"));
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
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"), rows);
}

function rowsOf(root) {
  return JsonFileUtils.of().readJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"));
}

function rowOf(root, id) {
  return rowsOf(root).find((d) => d.id === id);
}

function seedWorker(root, id, dispatch) {
  const now = new Date().toISOString();
  WorkersModel.of().registerWorker(root, {
    id,
    host: "custom",
    pid: process.pid,
    session: id,
    dispatch,
    stage: "S0",
    shard: "s1",
    started_at: now,
    heartbeat_at: now,
    heartbeat_ts: Date.now() / 1000,
    status: "running",
    log: join(root, ".capitalist", "workers", id, "output.log"),
    mode: "background",
  });
}

function addGuard(root, dispatch, worker, paths = ["/tmp/outside/a.txt"]) {
  const id = GuardLedgerModel.of().newGuardId(dispatch);
  GuardLedgerModel.of().appendRequest(root, {
    id,
    at: new Date().toISOString(),
    atTs: Date.now() / 1000,
    kind: "outside",
    action: "write",
    tool: "Bash",
    command: "echo x > /tmp/outside/a.txt",
    paths,
    worker,
    dispatch,
  });
  return id;
}

function asksOf(root) {
  const p = join(root, ".capitalist", "inbox", "qa.jsonl");
  return existsSync(p) ? JsonFileUtils.of().readJsonl(p) : [];
}

test("权限升级只写权限记录，不登记提问，也不影响同任务兄弟派单", () => {
  const root = sandbox();
  try {
    seedDispatch(root, "3-1", {status: "reported"});
    seedDispatch(root, "3-2");
    seedDispatch(root, "4-1");
    const gid = addGuard(root, "3-2", "3-P1");
    // 该派单尚在排队，没有存活进程：升级时当场挂起。
    GuardJudgeService.of().escalate(root, GuardRequestsModel.of().readGuardRequests(root).find((r) => r.id === gid), "需要用户确认", "是否允许写入该路径");

    const rec = GuardRequestsModel.of().readGuardRequests(root).find((r) => r.id === gid);
    assert.equal(rec.status, "escalated");
    assert.match(rec.why, /需要用户确认/);
    assert.match(rec.why, /是否允许写入该路径/);
    assert.equal(asksOf(root).length, 0, "权限升级不得登记提问");
    assert.deepEqual(InboxModel.of().openInboxAsks(root), []);

    const held = rowOf(root, "3-2");
    assert.equal(held.paused_reason, `guard:${gid}`);
    assert.equal(held.paused_scope, "guard");
    assert.ok(!held.slot_held, "排队中的派单被挂起时不占并发名额");

    assert.deepEqual([...GuardHoldService.of().blockedTaskNos(root)], [3], "等待裁决期间阻塞整个任务");
    const planning = SlotPlanningService.of();
    const rows = rowsOf(root);
    const askHold = new Set(GuardHoldService.of().blockedTaskNos(root));
    const ready = planning
      .readyOpenOf(rows, new Map(), {all: false, shards: []}, askHold, planning.chainBusyTaskNos(rows))
      .map((d) => String(d.id));
    assert.ok(!ready.includes("3-2"), "已挂起的派单不在候选中");
    assert.ok(ready.includes("4-1"), "其他任务不受影响");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("工作进程存活时升级不打断进程；退出后才由权限通道挂起，用户裁决后唤醒并恢复原会话", () => {
  const root = sandbox();
  try {
    seedDispatch(root, "3-1", {status: "claimed", worker: "3-P1"});
    seedWorker(root, "3-P1", "3-1");
    const gid = addGuard(root, "3-1", "3-P1");
    const rec = GuardRequestsModel.of().readGuardRequests(root).find((r) => r.id === gid);

    GuardJudgeService.of().escalate(root, rec, "无法判定");
    assert.equal(rowOf(root, "3-1").paused_reason, undefined, "进程仍在运行时不得直接挂起");
    assert.equal(GuardHoldService.of().escalatedForDispatch(root, "3-1").id, gid);

    // 工作进程结束本轮：按等待裁决处理，写 suspended 并挂起派单。
    WorkerLaunchService.of().onWorkerExit(root, rowOf(root, "3-1"), "3-P1", 0);
    assert.equal(WorkersModel.of().loadWorker(root, "3-P1").status, "suspended");
    const held = rowOf(root, "3-1");
    assert.equal(held.status, "open");
    assert.equal(held.paused_reason, `guard:${gid}`);
    assert.equal(held.paused_scope, "guard");
    assert.equal(held.slot_held, true);
    assert.match(String(held.note ?? ""), /该权限申请等待用户裁决/);

    // 用户批准：解除挂起、写回放行指令，全程不产生提问记录。
    GuardDecisionService.of().decideAsUser(root, {id: gid, verdict: "allow"});
    const released = rowOf(root, "3-1");
    assert.equal(released.paused_reason, undefined);
    assert.equal(released.paused_scope, undefined);
    assert.equal(released.status, "open");
    assert.equal(released.silent_start, true, "唤醒后沿用原会话，不展示启动新进程");
    assert.equal(released.resume_reason, "guard_release", "权限裁决恢复须与提问答复区分");
    assert.equal(released.note, undefined, "恢复后不残留等待裁决说明");
    const directives = DirectivesModel.of().listDirectives(root);
    assert.equal(directives.length, 1, "只投递一条放行指令");
    assert.match(directives[0].text, /【用户已批准】/);
    assert.equal(asksOf(root).length, 0, "裁决不得写入提问答复");

    assert.throws(
      () => GuardDecisionService.of().decideAsUser(root, {id: gid, verdict: "allow"}),
      /不在等待用户裁决状态/,
      "同一申请不得重复裁决",
    );
    assert.equal(DirectivesModel.of().listDirectives(root).length, 1, "重复裁决不得重复投递指令");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("工作进程存活时用户裁决只写一条指令、不挂起派单", () => {
  const root = sandbox();
  try {
    seedDispatch(root, "3-1", {status: "claimed", worker: "3-P1"});
    seedWorker(root, "3-P1", "3-1");
    const gid = addGuard(root, "3-1", "3-P1");
    GuardJudgeService.of().escalate(root, GuardRequestsModel.of().readGuardRequests(root).find((r) => r.id === gid), "无法判定");

    GuardDecisionService.of().decideAsUser(root, {id: gid, verdict: "allow"});
    assert.equal(rowOf(root, "3-1").paused_reason, undefined);
    const directives = DirectivesModel.of().listDirectives(root);
    assert.equal(directives.length, 1);
    assert.match(directives[0].text, /按原命令重新执行一次/);
    assert.equal(asksOf(root).length, 0);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("工作进程向监工提问再转用户仍是单条提问单通道，不触碰权限记录", () => {
  const root = sandbox();
  try {
    seedDispatch(root, "5-1", {status: "claimed", worker: "5-P1"});
    seedWorker(root, "5-P1", "5-1");
    const qid = InboxModel.of().appendAsk(root, {
      question: "这一版要不要保留旧样式",
      shard: "s1",
      dispatch: "5-1",
      worker: "5-P1",
      to: "supervisor",
      by: "worker",
      options: ["保留", "不保留"],
    });
    InboxModel.of().escalateAsk(root, qid, "需要用户决定");

    const asks = asksOf(root);
    assert.equal(asks.filter((r) => r.id === qid).length, 1, "转用户只改同一条记录的去向");
    assert.equal(asks.find((r) => r.id === qid).to, "user");
    assert.equal(GuardRequestsModel.of().readGuardRequests(root).length, 0, "提问通道不写权限记录");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});