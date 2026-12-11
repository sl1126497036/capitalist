/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 读接口的消息身份必须每轮一致。
 *
 * 前端按 id 合并消息：同一段内容更换 id 后会被视为新消息追加，界面上表现为同一条消息
 * 反复出现，直到切换离开并重建缓冲。守的是工作进程输出块与思考块：它们由日志切分而来，重建
 * 每次重建都是一次新的构造，身份只能基于稳定量。
 *
 * 过程块不是消息。它们的身份是过程号派生的 `任务号-proc-时间戳-段-块键`，不带消息编号，
 * 界面不提供引用与复制。判别依据与 `isMsgNo` 同一处。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, writeFileSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const PKG = __dirname + "/..";
const {SupervisorLogService} = require("../dist/service/board/message/SupervisorLogService.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {MsgIdModel} = require("../dist/model/message/MsgIdModel.js");
const {IdentityService} = require("../dist/service/board/message/IdentityService.js");
const {MessageStreamService} = require("../dist/service/board/message/MessageStreamService.js");

const SHARD = "a";
const TID = "shard:a";
const DISPATCH = "D-id1";
const WORKER = "W-id1";

/** 两行日志共用同一个事件时间：真实日志里同一毫秒会产生多个输出块。 */
const BORN = "2026-11-22T11:42:17.498Z";

/** 一段正文行；`▸` 开头会被切成新块。 */
const text = (body) =>
  JSON.stringify({
    type: "assistant",
    message: {content: [{type: "text", text: body}]},
    __timestamp: BORN,
  });

/** 一段思考行。 */
const think = (body) =>
  JSON.stringify({
    type: "assistant",
    message: {content: [{type: "thinking", thinking: body}]},
    __timestamp: BORN,
  });

function scenario() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-msgid-"));
  RootInitModel.of().createTaskRoot({target: "消息身份稳定性", policySpec: "minimal", root});
  for (const d of [
    "runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions",
    "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root",
  ]) {
    mkdirSync(join(root, ".capitalist", d), {recursive: true});
  }

  const startedAt = new Date(Date.now() - 60_000).toISOString();
  DispatchWriteModel.of().appendDispatch(root, {
    id: DISPATCH,
    at: startedAt,
    stage: "S0",
    shard: SHARD,
    action: "改 B",
    status: "running",
    lineage: DISPATCH,
  });

  const log = WorkersModel.of().workerLogPath(root, WORKER);
  mkdirSync(join(root, ".capitalist", "workers", WORKER), {recursive: true});
  writeFileSync(log, [think("先看结构"), text("▸ 读取一"), text("▸ 读取二"), text("收尾")].join("\n") + "\n");

  const t1 = Date.now() / 1000;
  WorkersModel.of().registerWorker(root, {
    id: WORKER,
    host: "generic",
    pid: process.pid,
    session: "sess-id1",
    dispatch: DISPATCH,
    shard: SHARD,
    stage: "S0",
    started_at: new Date((t1 - 60) * 1000).toISOString(),
    heartbeat_at: new Date(t1 * 1000).toISOString(),
    heartbeat_ts: t1,
    status: "running",
    log,
  });
  return {root, log};
}

const outputs = (messages) => messages.filter((m) => m.kind === "output");
const thinks = (messages) => messages.filter((m) => m.kind === "thinking");

test("输出块与思考块连续两次重建的 id 完全一致", () => {
  const {root} = scenario();
  const first = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  const second = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  assert.deepStrictEqual(
    second.messages.map((m) => m.id),
    first.messages.map((m) => m.id),
    "两次重建的 id 必须一致，否则前端会把同一块反复追加成新气泡",
  );
  assert.ok(outputs(first.messages).length >= 2, "日志里的多块输出都要出现");
  assert.equal(thinks(first.messages).length, 1, "思考块按插话切块，这里只有一块");
});

test("日志追加新内容后，旧块的 id 不变", () => {
  const {root, log} = scenario();
  const before = outputs(MessageStreamService.of().messages(root, TID, SHARD, {limit: 400}).messages).map((m) => m.id);
  writeFileSync(log, [text("▸ 读取三"), text("又一段")].join("\n") + "\n", {flag: "a"});
  const after = outputs(MessageStreamService.of().messages(root, TID, SHARD, {limit: 400}).messages).map((m) => m.id);
  for (const id of before) {
    assert.ok(after.includes(id), `旧块 ${id} 不能因为日志增长而换号`);
  }
});

test("过程块不带消息编号：不冒充消息，界面不给引用与复制", () => {
  const {root} = scenario();
  const page = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  const views = [...outputs(page.messages), ...thinks(page.messages)];
  assert.ok(views.length > 0);
  for (const m of views) {
    assert.equal(m.view, true, "过程块要带 view 标记");
    assert.equal(MsgIdModel.of().isMsgNo(m.id), false, `过程块 id 不得是消息编号：${m.id}`);
    assert.ok(IdentityService.of().isProcNo(m.id), `过程块身份应为 任务号-proc-时间戳-段-块键：${m.id}`);
  }
});

test("监工事件流与会话流：同一批事件两次重建的 id 一致", () => {
  const {root} = scenario();
  const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
  /* 两条同一毫秒的可引用事件：补号必须按源顺序取，不能受上一轮计数影响。 */
  for (const status of ["done", "closed"]) {
    LedgerModel.of().recordEvent(root, "dispatch_done", {dispatch: DISPATCH, at: BORN, status});
  }
  const log1 = SupervisorLogService.of().buildSupervisorLog(root, {limit: 200, hours: 1});
  const log2 = SupervisorLogService.of().buildSupervisorLog(root, {limit: 200, hours: 1});
  assert.deepStrictEqual(
    log2.messages.map((m) => m.id),
    log1.messages.map((m) => m.id),
    "监工事件流的 id 同样必须稳定",
  );
  const thread1 = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  const thread2 = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  assert.deepStrictEqual(
    thread2.messages.map((m) => m.id),
    thread1.messages.map((m) => m.id),
    "会话流里的补号事件同样必须稳定",
  );
});
