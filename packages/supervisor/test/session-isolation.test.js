/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const {ViewsService} = require("../dist/service/board/view/ViewsService.js");
const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const PKG = __dirname + "/..";
const {SupervisorLogService} = require("../dist/service/board/message/SupervisorLogService.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {MessageStreamService} = require("../dist/service/board/message/MessageStreamService.js");

const HEARTBEAT = [
  "supervisor_tick",
  "tick_window",
  "dispatch_orphan",
  "dispatch_retry",
  "dispatch_forced_finished",
  "dispatch_reaped",
  "redispatch_capped",
  "worker_gone",
  "worker_killed",
  "worker_looping_killed",
  "worker_heartbeat_rescued",
  "worker_reaped",
  "stage_stalled",
];

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-iso-"));
  RootInitModel.of().createTaskRoot({target: "会话隔离", policySpec: "minimal", root: base});
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(base, ".capitalist", _d), {recursive: true});
  mkdirSync(join(base, ".capitalist", "runtime"), {recursive: true});
  mkdirSync(join(base, ".capitalist", "ledger"), {recursive: true});
  mkdirSync(join(base, ".capitalist", ".root"), {recursive: true});
  return base;
}

/** 三个 worker，各自一份可识别的日志正文。 */
function threeWorkers(root) {
  const now = new Date().toISOString();
  const made = [];
  for (const [shard, mark] of [
    ["a", "ONLY-A-正文"],
    ["b", "ONLY-B-正文"],
    ["c", "ONLY-C-正文"],
  ]) {
    const id = `W-iso-${shard}`;
    const dispatch = `D-iso-${shard}`;
    const log = join(root, ".capitalist", "workers", id, "output.log");
    mkdirSync(join(root, ".capitalist", "workers", id), {recursive: true});
    writeFileSync(log, `${mark}：这一片只做 ${shard}\n${mark}：第二行\n`, "utf8");
    DispatchWriteModel.of().appendDispatch(root, {
      id: dispatch,
      at: now,
      stage: "S0",
      shard,
      action: `ACTION-${shard} 这一片只做 ${shard}`,
      status: "claimed",
      worker: id,
    });
    WorkersModel.of().registerWorker(root, {
      id,
      host: "generic",
      pid: 4000 + made.length,
      session: id,
      dispatch,
      stage: "S0",
      shard,
      started_at: now,
      heartbeat_at: now,
      heartbeat_ts: Date.now() / 1000,
      status: "running",
      log,
    });
    made.push({id, shard, mark, dispatch});
  }
  return made;
}

function supervisorMessages(root) {
  return SupervisorLogService.of().buildSupervisorLog(root, {limit: 400, hours: 6}).messages;
}

test("监工流里没有 worker 的过程消息：带 thread 的对话按进程归位", () => {
  const root = sandbox();
  threeWorkers(root);
  LedgerModel.of().recordEvent(root, "supervisor_chat_ask", {text: "SUPERVISOR-ONLY：这是对监工说的", thread: ""});
  LedgerModel.of().recordEvent(root, "supervisor_reply", {reply: "SUPERVISOR-ONLY：监工的回答", thread: ""});
  /* 三个 worker 会话里各自的对话，故意带同样的正文，只有 thread 不同。 */
  for (const shard of ["a", "b", "c"]) {
    LedgerModel.of().recordEvent(root, "supervisor_chat_ask", {
      text: `WORKER-ONLY-${shard}：只在 ${shard} 这一片`,
      thread: `s0/${shard}`,
      from: "user",
    });
    LedgerModel.of().recordEvent(root, "supervisor_reply", {
      reply: `WORKER-ONLY-${shard}：只在 ${shard} 这一片的回话`,
      thread: `s0/${shard}`,
      from: "supervisor",
    });
  }

  const msgs = supervisorMessages(root);
  const text = msgs.map((m) => m.text).join("\n");
  assert.ok(text.includes("SUPERVISOR-ONLY"), "监工自己的对话必须留在监工流");
  for (const shard of ["a", "b", "c"]) {
    assert.ok(!text.includes(`WORKER-ONLY-${shard}`), `worker ${shard} 的对话不得混入监工流`);
  }
  /* 任何一条带 worker 线程 id 的消息都不该出现。 */
  for (const m of msgs) {
    const t = String(m.thread || "");
    assert.ok(t === "" || t === "capitalist" || t === "capitalist:main", `监工流混进了会话 ${t} 的消息`);
  }
});

test("三个 worker 会话各自只看到自己的日志", () => {
  const root = sandbox();
  const made = threeWorkers(root);
  for (const w of made) {
    const r = MessageStreamService.of().messages(root, `s0/${w.shard}`, w.shard, {limit: 400});
    const text = r.messages.map((m) => m.text).join("\n");
    assert.ok(text.includes(w.mark), `${w.shard} 应当看到自己的日志`);
    for (const other of made) {
      if (other.shard === w.shard) continue;
      assert.ok(!text.includes(other.mark), `${w.shard} 看到了 ${other.shard} 的日志`);
    }
  }
});

test("心跳链路一条都不进监工流，异常只留记录", () => {
  const root = sandbox();
  threeWorkers(root);
  for (const name of HEARTBEAT) {
    LedgerModel.of().recordEvent(root, name, {
      shard: "a",
      dispatch: "D-iso-a",
      worker: "W-iso-a",
      stale: true,
      limit: 3
    });
  }
  LedgerModel.of().recordEvent(root, "dispatch_failed", {dispatch: "D-iso-b", shard: "b", note: "真的失败了"});

  const msgs = supervisorMessages(root);
  const seen = new Set(msgs.map((m) => String(m.event || "")));
  for (const name of HEARTBEAT) {
    assert.ok(!seen.has(name), `心跳事件 ${name} 不得出现在监工流（含过程日志层）`);
  }
  /* 真失败要留：收口的是心跳，不是所有坏消息。 */
  assert.ok(seen.has("dispatch_failed"), "真实的派单失败仍要上报");
  assert.ok(
    msgs.every((m) => m.tier !== "log" || !HEARTBEAT.includes(String(m.event || ""))),
    "过程日志层也不得有心跳事件",
  );
});

test("心跳异常合并成状态行的一行摘要", () => {
  const root = sandbox();
  LedgerModel.of().recordEvent(root, "worker_gone", {worker: "W-x", stale: true});
  LedgerModel.of().recordEvent(root, "dispatch_orphan", {dispatch: "D-x"});
  LedgerModel.of().recordEvent(root, "dispatch_orphan", {dispatch: "D-y"});
  LedgerModel.of().recordEvent(root, "redispatch_capped", {shard: "a", limit: 3});
  LedgerModel.of().recordEvent(root, "stalled", {});

  const st = ViewsService.of().buildSupervisorStatus(root);
  assert.match(st.heartbeat_note, /心跳超时 1/);
  assert.match(st.heartbeat_note, /重派 4/);
  assert.ok(!st.heartbeat_note.includes("\n"), "摘要必须是一行");
});
