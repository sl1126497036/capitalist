/**
 * 提问的受理方：工作进程的提问先交监工，监工判断不了才转用户。
 *
 * 判据：受理方写在问题记录上（默认交由用户，兼容旧记录）；等监工处理的问题不上面板；
 * 监工转交只改受理方并留下判断，答复仍走同一条路送达派单。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {AskScopeRules} = require("../dist/domain/ask/AskScopeRules.js");
const {AnswerService} = require("../dist/service/loop/AnswerService.js");
const {MessageSnapshotService} = require("../dist/service/board/message/MessageSnapshotService.js");
const {SupervisorRecordModel} = require("../dist/model/record/SupervisorRecordModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {ReapService} = require("../dist/service/loop/worker/ReapService.js");
const {PathsModel} = require("../dist/model/record/PathsModel.js");

function sandbox(name) {
  const root = mkdtempSync(join(tmpdir(), `capitalist-ask-routing-${name}-`));
  RootInitModel.of().createTaskRoot({target: "提问受理", policySpec: "minimal", root, supervisor: false});
  return root;
}

function seedDispatch(root, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-1",
    at: new Date(Date.now() - 60_000).toISOString(),
    status: "failed",
    action: "把这一节补完",
    title: "补完这一节",
    shard: "s1",
    lineage: "D-1",
    ...extra,
  });
}

function markSupervisorAlive(root) {
  const now = Date.now();
  SupervisorRecordModel.of().saveSupervisor(root, {
    pid: process.pid,
    status: "running",
    started_at: new Date(now - 60_000).toISOString(),
    heartbeat_at: new Date(now).toISOString(),
    heartbeat_ts: now / 1000,
    target: "提问受理",
    policy: "minimal",
    tick_sec: 5,
    worker_timeout_sec: 900,
    ticks: 1,
    max_workers: 1,
    worker_host: "generic",
  });
}

test("受理方：工作进程的提问写成监工，默认仍是用户，非法值按畸形记录忽略", () => {
  const root = sandbox("field");
  const toSupervisor = InboxModel.of().appendAsk(root, {
    question: "派单说“下列 2 处”，但没有列出是哪两处",
    shard: "s1",
    dispatch: "D-1",
    worker: "W-1",
    by: "worker",
    to: "supervisor",
  });
  InboxModel.of().appendAsk(root, {question: "整根要不要暂停", by: "supervisor"});

  const rows = InboxModel.of().readInbox(root).rows;
  assert.strictEqual(rows.find((r) => r.id === toSupervisor).to, "supervisor");
  const legacy = rows.find((r) => r.id !== toSupervisor);
  assert.strictEqual(legacy.to, undefined, "默认不写字段");
  assert.strictEqual(AskScopeRules.of().asksUser(legacy, true), true, "默认交由用户处理");

  writeFileSync(
    InboxModel.of().inboxLedgerPath(root),
    `${JSON.stringify({
      type: "ask",
      id: "QB",
      status: "open",
      at: new Date().toISOString(),
      text: "坏的受理方",
      to: "boss"
    })}\n`,
    "utf8",
  );
  const read = InboxModel.of().readInbox(root);
  assert.strictEqual(read.rows.length, 0, "非法受理方不进入可用记录");
  assert.strictEqual(read.ignored.length, 1);
  assert.match(read.ignored[0].reason, /受理方/);
});

test("受理标记与转交：标记落盘，转交保留监工判断并改受理方", () => {
  const root = sandbox("escalate");
  seedDispatch(root);
  const id = InboxModel.of().appendAsk(root, {
    question: "这一处和上一处是否重复",
    shard: "s1",
    dispatch: "D-1",
    worker: "W-1",
    by: "worker",
    to: "supervisor",
    detail: "派单没说清",
  });

  assert.strictEqual(InboxModel.of().markAskIntake(root, id, "2026-12-08T15:00:00.000Z"), true);
  assert.strictEqual(InboxModel.of().readInbox(root).rows[0].intake_at, "2026-12-08T15:00:00.000Z");

  assert.strictEqual(InboxModel.of().escalateAsk(root, id, "两处改的是不同文件，需要你定范围"), true);
  const row = InboxModel.of().readInbox(root).rows[0];
  assert.strictEqual(row.to, "user");
  assert.strictEqual(row.escalated_why, "两处改的是不同文件，需要你定范围");
  assert.strictEqual(row.context, "派单没说清\n监工判断：两处改的是不同文件，需要你定范围");
  assert.strictEqual(row.status, "open", "转交不等于答复，问题仍等用户");
});

test("受理判据：只把给用户的问题与监工不在线的问题算作用户待答", () => {
  const r = AskScopeRules.of();
  assert.strictEqual(r.asksUser({}, true), true);
  assert.strictEqual(r.asksUser({to: "user"}, true), true);
  assert.strictEqual(r.asksUser({to: "supervisor"}, true), false, "监工在处理时不打断用户");
  assert.strictEqual(r.asksUser({to: "supervisor"}, false), true, "监工不在线时直接给用户");
});

test("监工答复：答复记录标明监工身份，派单按同一条路重开", () => {
  const root = sandbox("answer");
  seedDispatch(root);
  const id = InboxModel.of().appendAsk(root, {
    question: "清单里没有具体位置",
    shard: "s1",
    dispatch: "D-1",
    worker: "W-1",
    by: "worker",
    to: "supervisor",
  });

  const res = AnswerService.of().answerQuestion(root, id, {
    text: "按 reports/wording-uncommitted-audit.md 的 G3–G6、G10–G12 执行",
    by: "supervisor",
  });
  assert.strictEqual(res.ok, true, res.why);
  assert.ok(res.resumed && res.resumed !== "D-1", "已结束的派单重开一张派单");

  const answered = InboxModel.of().readInbox(root).rows.filter((r) => r.type === "answer");
  assert.strictEqual(answered.length, 1);
  assert.strictEqual(answered[0].by, "supervisor", "答复方是监工");

  const directs = JsonFileUtils.of().readJsonl(join(root, ".capitalist", "ledger", "direct.jsonl"));
  assert.strictEqual(directs.length, 1, "答复作为投递记录送达派单");
  assert.match(String(directs[0].text), /wording-uncommitted-audit/);
});

test("看板：监工在线时，等监工处理的问题不上面板；监工不在线时照常显示", () => {
  const alive = sandbox("board-alive");
  seedDispatch(alive);
  markSupervisorAlive(alive);
  InboxModel.of().appendAsk(alive, {
    question: "派单缺清单",
    shard: "s1",
    dispatch: "D-1",
    worker: "W-1",
    by: "worker",
    to: "supervisor",
  });
  assert.strictEqual(MessageSnapshotService.of().buildSnapshot(alive).asks.length, 0);

  const offline = sandbox("board-offline");
  seedDispatch(offline);
  InboxModel.of().appendAsk(offline, {
    question: "派单缺清单",
    shard: "s1",
    dispatch: "D-1",
    worker: "W-1",
    by: "worker",
    to: "supervisor",
  });
  const asks = MessageSnapshotService.of().buildSnapshot(offline).asks;
  assert.strictEqual(asks.length, 1, "监工不在线时不能把问题藏起来");
  assert.strictEqual(asks[0].text, "派单缺清单");
});

function seedStoppedWorker(root) {
  WorkersModel.of().registerWorker(root, {
    id: "W-1",
    host: "generic",
    pid: 0,
    session: "s-W-1",
    dispatch: "D-1",
    shard: "s1",
    stage: "S0",
    started_at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat_at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat_ts: Date.now() / 1000 - 60,
    status: "exited",
    log: join(PathsModel.of().supervisorDir(root), "workers", "W-1", "output.log"),
  });
}

test("回收：挂着未裁决问题的派单不判失败，避免同一段被重派两遍", async () => {
  const root = sandbox("reap");
  seedDispatch(root, {status: "claimed", worker: "W-1"});
  seedStoppedWorker(root);
  InboxModel.of().appendAsk(root, {
    question: "派单缺清单",
    shard: "s1",
    dispatch: "D-1",
    worker: "W-1",
    by: "worker",
    to: "supervisor",
  });

  await ReapService.of().reap(root, 900, () => {
  }, 300);
  const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === "D-1");
  assert.strictEqual(d.status, "claimed", "等答复期间保持进行中，不判失败");
});

test("答复停在提问处的派单：结束本次尝试并重开派单，答复随新派单生效", () => {
  const root = sandbox("answer-stopped");
  seedDispatch(root, {status: "claimed", worker: "W-1"});
  seedStoppedWorker(root);
  const id = InboxModel.of().appendAsk(root, {
    question: "清单里没有具体位置",
    shard: "s1",
    dispatch: "D-1",
    worker: "W-1",
    by: "worker",
    to: "supervisor",
  });

  const res = AnswerService.of().answerQuestion(root, id, {
    text: "按 reports/wording-uncommitted-audit.md 的 G3–G6 执行",
    by: "supervisor",
  });
  assert.strictEqual(res.ok, true, res.why);
  assert.ok(res.resumed && res.resumed !== "D-1", "应重开一张派单接续");

  const rows = DispatchReadsModel.of().readDispatches(root);
  const old = rows.find((x) => x.id === "D-1");
  assert.strictEqual(old.status, "failed");
  assert.match(String(old.note), /停在提问处/);
  const fresh = rows.find((x) => x.id === res.resumed);
  assert.strictEqual(fresh.status, "open");
  assert.strictEqual(fresh.lineage, "D-1");
});
