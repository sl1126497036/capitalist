/**
 * 消息引用的持久化与重建（派单：聊天消息引用刷新后丢失）+ 严重异常摘要（上下文瘦身）。
 *
 * 钉住三件事：
 *   1. recordUserMessage 带 quote 时，supervisor_chat_ask 事件持久化 quote 与 quote_text；
 *      不带引用时两个字段都不写（老行为不变）。
 *   2. buildSupervisorLog 重建时把 quote / quote_text 原样下发，前端按同一字段画
 *      引用块，刷新后不再只剩正文。
 *   3. severeSupervisorEventLines 只取白名单内的严重异常，心跳（supervisor_tick）与过程流水进不来，
 *      条数有上限。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync, appendFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {MessageWriteService} = require("../dist/service/board/chat/MessageWriteService.js");
const {SupervisorLogService} = require("../dist/service/board/message/SupervisorLogService.js");
const {MsgIdModel} = require("../dist/model/message/MsgIdModel.js");

const {ReloadGuardService} = require("../dist/service/context/ReloadGuardService.js");
const {SupervisorContextService} = require("../dist/service/context/SupervisorContextService.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
/* 这些用例模拟监工面板直发，消息由监工承接。 */
const SUPERVISOR_MSG = MsgIdModel.of().userMsgDirectionOf("supervisor");

function sandbox(name = "capitalist-msg-quote-") {
  return mkdtempSync(join(tmpdir(), name));
}

function eventsOf(root, name) {
  return JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)).filter((e) => String(e.event ?? e.kind) === name);
}

test("带引用的指令：quote 与原文摘要随 supervisor_chat_ask 持久化", () => {
  const root = sandbox();
  MessageWriteService.of().recordUserMessage(root, {
    text: "按这张图改",
    quote: "SE-abc123",
    quoteText: "把顶栏改成一行",
    direction: SUPERVISOR_MSG,
  });
  const rows = eventsOf(root, "supervisor_chat_ask");
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].quote, "SE-abc123");
  assert.strictEqual(rows[0].quote_text, "把顶栏改成一行");
});

test("不带引用的指令：不写 quote 字段（老行为不变）", () => {
  const root = sandbox();
  MessageWriteService.of().recordUserMessage(root, {text: "现在什么情况", direction: SUPERVISOR_MSG});
  const rows = eventsOf(root, "supervisor_chat_ask");
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].quote, undefined);
  assert.strictEqual(rows[0].quote_text, undefined);
});

test("重建路径：buildSupervisorLog 把引用原样下发", () => {
  const root = sandbox();
  MessageWriteService.of().recordUserMessage(root, {
    text: "按这张图改",
    quote: "SE-abc123",
    quoteText: "把顶栏改成一行",
    direction: SUPERVISOR_MSG,
  });
  const log = SupervisorLogService.of().buildSupervisorLog(root, {limit: 50});
  /* 消息对象可能不带 msg_id（视图层用指纹兜底），按角色与正文定位该消息。 */
  const hit = log.messages.find((m) => m.role === "user" && m.text === "按这张图改");
  assert.ok(hit, "用户指令应出现在监工流里");
  assert.strictEqual(hit.quote, "SE-abc123");
  assert.strictEqual(hit.quote_text, "把顶栏改成一行");
});

test("严重异常摘要：心跳与过程流水进不来，只有白名单内的严重事件", () => {
  const root = sandbox();
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  const events = join(root, ".capitalist", "ledger", "events.jsonl");
  const row = (e) => `${JSON.stringify(e)}\n`;
  appendFileSync(
    events,
    row({at: "2026-11-05T01:00:00.000Z", event: "supervisor_tick", n: 1}) +
    row({at: "2026-11-05T01:00:05.000Z", event: "supervisor_done", stage: "WORK"}) +
    row({at: "2026-11-05T01:00:10.000Z", event: "supervisor_chat_ask", text: "在吗"}) +
    row({at: "2026-11-05T01:00:20.000Z", event: "worker_killed", worker: "W-1", reason: "worker timeout"}) +
    row({at: "2026-11-05T01:00:30.000Z", event: "policy_error", error: "bad json"}) +
    row({at: "2026-11-05T01:00:40.000Z", event: "supervisor_tick", n: 2}),
  );
  const lines = ReloadGuardService.of().severeSupervisorEventLines(root);
  assert.strictEqual(lines.length, 2, "只有两条严重异常");
  assert.ok(lines[0].includes("中断进程"), "worker_killed 显示中文标签");
  assert.ok(lines[0].includes("W-1"));
  assert.ok(lines[1].includes("守卫解析失败"), "policy_error 显示中文标签");
  /* 心跳与普通事件不出现在摘要里 */
  assert.ok(lines.every((l) => !l.includes("心跳") && !l.includes("在吗")));
});

test("严重异常摘要：最多 max 条，取最近的", () => {
  const root = sandbox();
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  const events = join(root, ".capitalist", "ledger", "events.jsonl");
  let body = "";
  for (let i = 0; i < 12; i += 1) {
    body += JSON.stringify({
      at: `2026-11-05T02:${String(i).padStart(2, "0")}:00.000Z`,
      event: "dispatch_failed",
      dispatch: `D-${i}`,
      reason: `失败 ${i}`,
    }) + "\n";
  }
  writeFileSync(events, body);
  const lines = ReloadGuardService.of().severeSupervisorEventLines(root, 5);
  assert.strictEqual(lines.length, 5);
  assert.ok(lines[0].includes("D-7"), "取最近 5 条，时间正序");
  assert.ok(lines[4].includes("D-11"));
});

test("单轮注入上限：没有会话记录时为本工作区新建会话", () => {
  const root = sandbox();
  LedgerModel.of().recordEvent(root, "supervisor_tick", {n: 1});
  const prevProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  process.env.USERPROFILE = root;
  process.env.HOME = root;
  try {
    assert.match(SupervisorContextService.of().supervisorChatTurnSessionId(root), /^capitalist-chat-w[0-9a-f]{8}$/);
  } finally {
    if (prevProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevProfile;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
});
