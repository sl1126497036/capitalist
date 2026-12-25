/**
 * 提问期间的挂起。
 *
 * 判据：同一任务有未答问题时该任务不再被调度；按任务暂停只动点名任务，保留并发名额；
 * 答复后仅解除本次提问添加的标记，用户手动设置的暂停与全局暂停不受影响。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const {AskHoldService} = require("../dist/service/loop/AskHoldService.js");
const {AnswerService} = require("../dist/service/loop/AnswerService.js");
const {SlotPlanningService} = require("../dist/service/loop/phases/scheduling/SlotPlanningService.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

const DIRS = [
  "runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions",
  "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root",
];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ask-hold-"));
  for (const d of DIRS) mkdirSync(join(root, ".capitalist", d), {recursive: true});
  return root;
}

// 一条派单：`status` 决定该派单处于排队、运行中还是已上报。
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

function seedAsk(root, dispatch, extra = {}) {
  return InboxModel.of().appendAsk(root, {
    question: "这一版要不要保留旧样式",
    shard: "s1",
    dispatch,
    by: "worker",
    ...extra,
  });
}

function rowsOf(root) {
  return JsonFileUtils.of().readJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"));
}

test("看板状态区分等待用户答复与答复判定中，监工在线问题不占人工等待态", () => {
  const root = sandbox();
  const userQid = seedAsk(root, "71-1", {to: "user"});
  seedAsk(root, "72-1", {to: "supervisor"});

  let states = AskHoldService.of().boardStatesByDispatch(root);
  assert.equal(states.get("71-1"), "waiting");
  assert.equal(states.has("72-1"), false);

  InboxModel.of().answerAsk(root, userQid, "继续测试", {by: "user"});
  states = AskHoldService.of().boardStatesByDispatch(root);
  assert.equal(states.get("71-1"), "answering");
});

test("同一任务有未答问题时不再派发新派单，其他任务不受影响", () => {
  const root = sandbox();
  seedDispatch(root, "71-1", {status: "reported"});
  seedDispatch(root, "71-2");
  seedDispatch(root, "72-1");
  seedAsk(root, "71-1");

  const hold = AskHoldService.of().blockedTaskNos(root);
  assert.deepEqual([...hold], [71]);

  const ready = SlotPlanningService.of()
    .readyOpenOf(rowsOf(root), new Map(), {all: false, shards: []}, hold)
    .map((d) => String(d.id));
  assert.ok(!ready.includes("71-2"), "有未答问题的任务不应新建派单");
  assert.ok(ready.includes("72-1"), "其他任务不受影响");
});

test("退出挂起只接受当前未落地提问，claimed 派单原地保留名额", () => {
  const root = sandbox();
  seedDispatch(root, "71-1", {status: "claimed", worker: "71-P1"});
  const ask = seedAsk(root, "71-1", {to: "user"});

  assert.equal(AskHoldService.of().hibernateAfterAskExit(root, "71-1", "Q-other"), "");
  assert.equal(rowsOf(root)[0].status, "claimed", "提问不匹配时不得改变退出回收状态");

  assert.equal(AskHoldService.of().hibernateAfterAskExit(root, "71-1", ask), ask);
  const held = rowsOf(root)[0];
  assert.equal(held.status, "open");
  assert.equal(held.paused_reason, `asked:${ask}`);
  assert.equal(held.paused_scope, "ask");
  assert.equal(held.slot_held, true);
  assert.match(String(held.note), /等待用户答复/);

  assert.equal(AskHoldService.of().hibernateAfterAskExit(root, "71-1", ask), "", "已挂起的派单不重复迁移");

  seedDispatch(root, "72-1", {status: "claimed", worker: "72-P1"});
  const supervisorAsk = seedAsk(root, "72-1", {to: "supervisor"});
  assert.equal(
    AskHoldService.of().hibernateAfterAskExit(root, "72-1", supervisorAsk),
    "",
    "监工在线受理的问题不进入人工退出挂起",
  );
  assert.equal(rowsOf(root).find((d) => d.id === "72-1").status, "claimed");
});

test("已关闭或已落地答复的旧提问不再触发退出挂起", () => {
  const root = sandbox();
  seedDispatch(root, "71-1", {status: "claimed", worker: "71-P1"});
  const closedAsk = seedAsk(root, "71-1");
  InboxModel.of().closeAsks(root, {ask: closedAsk}, "dismissed");
  assert.equal(AskHoldService.of().hibernateAfterAskExit(root, "71-1", closedAsk), "");
  assert.equal(rowsOf(root)[0].status, "claimed");

  const answeredAsk = seedAsk(root, "71-1");
  InboxModel.of().answerAsk(root, answeredAsk, "继续", {by: "user"});
  InboxModel.of().markAnswerOutcome(root, answeredAsk, "instruct", "继续");
  assert.equal(AskHoldService.of().hibernateAfterAskExit(root, "71-1", answeredAsk), "");
  assert.equal(rowsOf(root)[0].status, "claimed");
});

test("提问后进程退出仍占并发槽，并阻塞同任务后续派单", () => {
  const root = sandbox();
  seedDispatch(root, "1-1", {status: "claimed", worker: "1-P1", shard: "s1"});
  const ask = seedAsk(root, "1-1", {to: "user"});
  assert.equal(AskHoldService.of().hibernateAfterAskExit(root, "1-1", ask), ask);

  // 另外两个进行中的派单没有活 worker 记录，按已领取派单各占一个槽；加上提问挂起单，共 3 个。
  seedDispatch(root, "2-1", {status: "claimed", worker: "2-P1", shard: "s2"});
  seedDispatch(root, "3-1", {status: "claimed", worker: "3-P1", shard: "s3"});
  seedDispatch(root, "1-2", {shard: "s1"});
  seedDispatch(root, "C1", {parent: "1-1", parent_reason: "等待父派单产物", shard: "s1"});
  seedDispatch(root, "4-1", {shard: "s4"});

  const planning = SlotPlanningService.of();
  let rows = rowsOf(root);
  assert.equal(planning.heldSlots(rows), 1, "提问挂起单保留槽位");
  assert.equal(planning.occupiedSlots(root, rows), 3, "进程退出不释放并发名额");

  const askHold = AskHoldService.of().blockedTaskNos(root);
  const ready = planning
    .readyOpenOf(rows, new Map(), {all: false, shards: []}, askHold, planning.chainBusyTaskNos(rows))
    .map((d) => String(d.id));
  assert.ok(!ready.includes("1-2"), "同一任务的后续派单不能越过未答复问题调度");
  assert.ok(!ready.includes("C1"), "树结构子派单还受父派单未结束的依赖门闩阻塞");
  assert.ok(ready.includes("4-1"), "其他任务仍可使用剩余调度能力");

  InboxModel.of().answerAsk(root, ask, "继续", {by: "user"});
  InboxModel.of().markAnswerOutcome(root, ask, "instruct", "继续");
  AskHoldService.of().release(root, ask);
  rows = rowsOf(root);
  assert.equal(planning.heldSlots(rows), 0, "答复解除后释放保留槽位");
  const resumedHold = AskHoldService.of().blockedTaskNos(root);
  const resumedReady = planning
    .readyOpenOf(rows, new Map(), {all: false, shards: []}, resumedHold, planning.chainBusyTaskNos(rows))
    .map((d) => String(d.id));
  assert.ok(resumedReady.includes("1-2"), "问题关闭后同任务调度恢复");
});

test("按任务暂停保留名额，答复后仅解除本次提问添加的标记", () => {
  const root = sandbox();
  seedDispatch(root, "71-1", {status: "reported"});
  seedDispatch(root, "72-1", {status: "claimed"});
  seedDispatch(root, "74-1");
  seedDispatch(root, "73-1", {
    paused_at: new Date().toISOString(),
    paused_by: "user",
    paused_reason: "用户手动暂停",
  });
  const ask = seedAsk(root, "71-1");

  const out = AskHoldService.of().holdTasks(root, ask, [72, 73, 74], ["71-1"]);
  assert.deepEqual(out.marked, ["72-1", "74-1"], "手动暂停的派单不重复标记");

  // 运行中的该派单保留名额，恢复后直接启动；排队单原本未占用名额，仅冻结状态。
  const held = rowsOf(root).find((d) => d.id === "72-1");
  assert.equal(held.slot_held, true, "运行中派单应保留并发名额");
  assert.equal(rowsOf(root).find((d) => d.id === "74-1").slot_held, undefined);
  assert.match(String(held.paused_reason), new RegExp(`^asked:${ask}$`));

  InboxModel.of().markAskHold(root, ask, [71, 72]);
  // 记录中的范围与添加标记的派单取并集：监工仅登记一部分，标记过的派单也应计入。
  assert.deepEqual(AskHoldService.of().heldTasksOf(root, InboxModel.of().openInboxAsks(root)[0]), [71, 72, 74]);

  // 答复后本问题添加的标记解除，用户手动设置的暂停保留。
  AnswerService.of().answerQuestion(root, ask, {text: "保留旧样式", by: "supervisor"});
  const after = rowsOf(root);
  assert.equal(after.find((d) => d.id === "72-1").paused_at, undefined, "答复后应恢复");
  assert.ok(after.find((d) => d.id === "73-1").paused_at, "用户手动暂停不应被答复解除");
});

test("问题转用户后立即活动挂起：先停止存活进程，每轮补偿幂等，监工在线问题不挂起，答复静默唤醒", () => {
  const root = sandbox();
  // 运行中的派单与 running 进程记录；pid 0 是安全占位值，killTree 对 <=0 直接返回，不会误杀测试进程。
  seedDispatch(root, "81-1", {status: "claimed", worker: "81-P1"});
  WorkersModel.of().registerWorker(root, {
    id: "81-P1",
    host: "custom",
    pid: 0,
    session: "81-P1",
    dispatch: "81-1",
    stage: "S1",
    shard: "s1",
    started_at: new Date().toISOString(),
    heartbeat_at: new Date().toISOString(),
    heartbeat_ts: Date.now() / 1000,
    status: "running",
    mode: "background",
    log: join(root, ".capitalist", "workers", "81-P1", "output.log"),
  });
  const userQid = seedAsk(root, "81-1", {to: "user"});

  // 监工在线受理的问题不进入人工挂起：即使派单处于 claimed 状态，补偿也不得改动该派单。
  seedDispatch(root, "82-1", {status: "claimed", worker: "82-P1"});
  seedAsk(root, "82-1", {to: "supervisor"});

  assert.equal(AskHoldService.of().reconcileUserHolds(root), 1, "只挂起转用户的问题派单");
  const held = rowsOf(root).find((d) => d.id === "81-1");
  assert.equal(held.status, "open", "claimed 先退回 open，避免退出回收误判进程丢失");
  assert.equal(held.paused_reason, `asked:${userQid}`);
  assert.equal(held.paused_scope, "ask");
  assert.equal(held.slot_held, true, "活动挂起保留并发名额");
  assert.equal(
    WorkersModel.of().loadWorker(root, "81-P1").status,
    "exited",
    "活动挂起先停止进程并将进程记录收尾为退出",
  );
  assert.equal(rowsOf(root).find((d) => d.id === "82-1").paused_reason, undefined, "监工在线问题不活动挂起");

  // 幂等：派单已暂停后重复补偿不重复写入挂起事件。
  assert.equal(AskHoldService.of().reconcileUserHolds(root), 0);
  const heldEvents = JsonFileUtils.of()
    .readJsonl(join(root, ".capitalist", "ledger", "events.jsonl"))
    .filter((e) => e.event === "tasks_held_by_ask");
  assert.equal(heldEvents.length, 1, "同一派单只写入一条挂起事件");
  assert.equal(heldEvents[0].stopped, true, "活动挂起事件标记 stopped，区别于退出回收的 hibernated");

  // 用户答复后静默唤醒本派单：仅清除暂停标记且不写入 dispatch_wake，看板不出现调度卡片。
  InboxModel.of().answerAsk(root, userQid, "继续", {by: "user"});
  InboxModel.of().markAnswerOutcome(root, userQid, "instruct", "继续");
  const releasedIds = AskHoldService.of().release(root, userQid, "答复", {silentOwnWake: true});
  assert.deepEqual(releasedIds, ["81-1"]);
  assert.equal(rowsOf(root).find((d) => d.id === "81-1").paused_reason, undefined);
  const eventsAfter = JsonFileUtils.of().readJsonl(join(root, ".capitalist", "ledger", "events.jsonl"));
  assert.ok(!eventsAfter.some((e) => e.event === "dispatch_wake"), "本派单静默唤醒不写入 dispatch_wake");
});
