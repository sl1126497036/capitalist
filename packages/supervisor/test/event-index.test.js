/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 事件台账的读取范围。
 *
 * 守的故障：会话消息流原先只读 `events.jsonl` 末尾 512 KB。台账是全局追加文件，
 * 空转心跳与工具流水一天就把它顶出几 MB，较早派单的申报、回报与裁决随之被挤出窗口，
 * 会话里只剩工作进程的输出，界面上「申报」「回执」整类消失。
 * 这里按三条判据守：窗口之外的申报仍上屏、索引随文件增长、同一条事件不因归属两条索引而重复。
 */

const test = require("node:test");
const assert = require("node:assert");
const {appendFileSync, mkdirSync, mkdtempSync, statSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {MessageStreamService} = require("../dist/service/board/message/MessageStreamService.js");
const {MessageLogsService} = require("../dist/service/board/message/MessageLogsService.js");

const SHARD = "a";
const TID = "shard:a";
const DISPATCH = "301-1";
const WORKER = "301-P1";

function root(dir) {
  const r = mkdtempSync(join(tmpdir(), `capitalist-${dir}-`));
  RootInitModel.of().createTaskRoot({target: "事件台账读取范围", policySpec: "minimal", root: r});
  for (const d of [
    "runtime", "ledger", "model", "board", "config", "meta", "workers",
    "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root",
  ]) {
    mkdirSync(join(r, ".capitalist", d), {recursive: true});
  }
  DispatchWriteModel.of().appendDispatch(r, {
    id: DISPATCH,
    at: new Date(Date.now() - 600_000).toISOString(),
    stage: "S0",
    shard: SHARD,
    action: "核对一处文案",
    status: "running",
    lineage: DISPATCH,
  });
  const t1 = Date.now() / 1000;
  WorkersModel.of().registerWorker(r, {
    id: WORKER,
    host: "generic",
    pid: process.pid,
    session: "sess-range",
    dispatch: DISPATCH,
    shard: SHARD,
    stage: "S0",
    started_at: new Date((t1 - 600) * 1000).toISOString(),
    heartbeat_at: new Date(t1 * 1000).toISOString(),
    heartbeat_ts: t1,
    status: "running",
    log: WorkersModel.of().workerLogPath(r, WORKER),
  });
  return r;
}

// 往台账里灌一段与业务无关的流水，把尾部窗口顶到业务事件之后。
function flood(r, bytes = 900_000) {
  const file = LedgerModel.of().eventsPath(r);
  const pad = "x".repeat(80);
  const rows = [];
  for (let i = 0; rows.length * 140 < bytes; i += 1) {
    rows.push(JSON.stringify({
      at: new Date().toISOString(),
      at_ts: Date.now() / 1000,
      event: "supervisor_tick",
      kind: "supervisor_tick",
      n: i,
      pad
    }));
  }
  appendFileSync(file, `${rows.join("\n")}\n`);
  return statSync(file).size;
}

const ofKind = (messages, kind) => messages.filter((m) => m.kind === kind);

test("尾部窗口之外的申报仍显示", () => {
  const r = root("range-far");
  LedgerModel.of().recordEvent(r, "mq_message", {
    id: "301-W2S-1796834778597",
    from: WORKER,
    dispatch: DISPATCH,
    shard: SHARD,
    kind: "question",
    text: "判据③与工作区现状冲突，请确认按增量口径验收。",
    evidence: "",
  });
  const size = flood(r);
  assert.ok(size > 512_000, "填充后记录应超过原来的尾部窗口");

  const {messages} = MessageStreamService.of().messages(r, TID, SHARD, {limit: 400});
  const asked = ofKind(messages, "verdict").filter((m) => m.mqkind === "question");
  assert.equal(asked.length, 1, "窗口外的申报仍需显示");
  assert.match(String(asked[0].id), /-W2S-/, "申报编号仍是工作进程发出的 W2S");
});

test("索引随文件增长：新写入的申报同样取得到", () => {
  const r = root("range-grow");
  const first = MessageStreamService.of().messages(r, TID, SHARD, {limit: 400}).messages;
  assert.equal(ofKind(first, "verdict").filter((m) => m.mqkind).length, 0, "冷启动时还没有申报");

  LedgerModel.of().recordEvent(r, "mq_message", {
    id: "301-W2S-1796834788086",
    from: WORKER,
    dispatch: DISPATCH,
    shard: SHARD,
    kind: "done",
    text: "按派单改完一处文案，grep 0 命中。",
    evidence: "",
  });
  const next = MessageStreamService.of().messages(r, TID, SHARD, {limit: 400}).messages;
  const done = ofKind(next, "verdict").filter((m) => m.mqkind === "done");
  assert.equal(done.length, 1, "增量补齐后新答复要显示");
});

test("同一条事件归属派单与进程两条索引，只显示一次", () => {
  const r = root("range-dedupe");
  LedgerModel.of().recordEvent(r, "worker_start", {dispatch: DISPATCH, worker: WORKER, shard: SHARD});
  const {messages} = MessageStreamService.of().messages(r, TID, SHARD, {limit: 400});
  const starts = messages.filter((m) => m.event === "worker_start");
  assert.equal(starts.length, 1, "两条索引取到同一行时只出一条");
});

test("按时间回溯读取覆盖到指定时间点", () => {
  const r = root("range-since");
  const askedAt = Date.now() - 3 * 3600 * 1000;
  LedgerModel.of().recordEvent(r, "worker_gone", {
    at: new Date(askedAt).toISOString(),
    at_ts: askedAt / 1000,
    dispatch: DISPATCH,
    worker: WORKER,
    stale: true,
  });
  flood(r);

  const file = LedgerModel.of().eventsPath(r);
  const tail = MessageLogsService.of().readJsonlFromTail(file, 512_000);
  const tailHasAsked = tail.some((e) => String(e.event ?? e.kind ?? "") === "worker_gone");
  assert.equal(tailHasAsked, false, "尾部窗口已经够不到这条事件");

  const rows = MessageLogsService.of().readJsonlSince(file, askedAt / 1000);
  assert.ok(
    rows.some((e) => String(e.event ?? e.kind ?? "") === "worker_gone"),
    "按时间扩窗后应覆盖到指定时间点",
  );
});
