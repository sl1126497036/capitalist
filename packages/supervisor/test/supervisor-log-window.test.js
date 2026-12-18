/**
 * 监工历史时间窗：窗口之外、但仍属于当前会话代的记录必须经 has_older 告知前端“还有更早”，
 * 看板按 24 小时逐档向前扩窗；会话边界之前的上一代记录任何窗口都不加载。
 * 否则跨天再打开看板时监工会话空白，且没有“展开更早”的入口。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {SupervisorLogService} = require("../dist/service/board/message/SupervisorLogService.js");

const HOUR_MS = 3600_000;

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-log-window-"));
  for (const d of [
    "runtime",
    "ledger",
    "model",
    "board",
    "config",
    "meta",
    "workers",
    "sessions",
    "inbox",
    "mq",
    "guard",
    "brain",
    "reload",
    "locks",
    "archive",
  ]) {
    mkdirSync(join(root, ".capitalist", d), {recursive: true});
  }
  writeFileSync(
    join(root, ".capitalist", "runtime", "supervisor.json"),
    JSON.stringify({heartbeat_ts: Date.now() / 1000}),
    "utf8",
  );
  return root;
}

function isoAgo(ms) {
  return new Date(Date.now() - ms).toISOString();
}

function writeEvents(root, rows) {
  writeFileSync(
    join(root, ".capitalist", "ledger", "events.jsonl"),
    rows.map((r) => `${JSON.stringify(r)}\n`).join(""),
    "utf8",
  );
}

function ask(at, id, text) {
  return {event: "supervisor_chat_ask", at, msg_id: id, text};
}

test("跨天的同会话历史落在 6 小时窗口外时标记 has_older，放宽窗口后可取回", () => {
  const root = sandbox();
  // 会话边界与对话都在两天前：会话没有换代，只是记录时间早于默认窗口。
  writeEvents(root, [
    {event: "chat_session_new", at: isoAgo(49 * HOUR_MS), session: "s-old"},
    ask(isoAgo(48 * HOUR_MS), "1-U2S-1763600000001", "前天的第一条指令"),
    ask(isoAgo(47 * HOUR_MS), "1-U2S-1763600000002", "前天的第二条指令"),
  ]);

  const recent = SupervisorLogService.of().buildSupervisorLog(root, {limit: 400, hours: 6});
  assert.equal(recent.messages.length, 0, "默认 6 小时窗口内没有消息时列表应为空");
  assert.equal(recent.has_older, true, "窗口外仍有同会话历史，必须给出“展开更早”入口");

  const all = SupervisorLogService.of().buildSupervisorLog(root, {limit: 400, hours: 0});
  const texts = all.messages.map((m) => String(m.text || ""));
  assert.ok(texts.some((t) => t.includes("前天的第一条指令")), "hours=0 应取回窗口外的用户指令");
  assert.ok(texts.some((t) => t.includes("前天的第二条指令")), "hours=0 应取回窗口外的后续指令");
});

test("会话边界晚于时间窗下界时，边界之前的上一代历史不提供展开", () => {
  const root = sandbox();
  // 新会话在 1 小时前建立（处于 6 小时窗口内），上一代消息早在两天前。
  writeEvents(root, [
    ask(isoAgo(48 * HOUR_MS), "1-U2S-1763600000003", "上一代的跨天消息"),
    {event: "chat_session_new", at: isoAgo(HOUR_MS), session: "s-new"},
    ask(isoAgo(30 * 60_000), "1-U2S-1763600000004", "本代的消息"),
  ]);

  const log = SupervisorLogService.of().buildSupervisorLog(root, {limit: 400, hours: 6});
  const texts = log.messages.map((m) => String(m.text || ""));
  assert.ok(texts.some((t) => t.includes("本代的消息")), "当前会话的消息必须显示");
  assert.ok(!texts.some((t) => t.includes("上一代的跨天消息")), "会话边界之前的消息不得显示");
  assert.equal(log.has_older, false, "上一代历史不属于当前会话，不提供展开入口");
});

test("展开按 24 小时逐档扩窗，覆盖当前会话代起点后到底，且不加载上一代", () => {
  const root = sandbox();
  // 当前会话代始于 60 小时前；代内三条消息分别在 50、30、1 小时前，70 小时前另有一条上一代消息。
  writeEvents(root, [
    ask(isoAgo(70 * HOUR_MS), "1-U2S-1763600000010", "上一代消息"),
    {event: "chat_session_new", at: isoAgo(60 * HOUR_MS), session: "s-current"},
    ask(isoAgo(50 * HOUR_MS), "1-U2S-1763600000011", "代内最早一段"),
    ask(isoAgo(30 * HOUR_MS), "1-U2S-1763600000012", "代内中段"),
    ask(isoAgo(HOUR_MS), "1-U2S-1763600000013", "代内最近一段"),
  ]);

  const load = (hours) =>
    SupervisorLogService.of().buildSupervisorLog(root, {limit: 400, hours});

  // 默认 24 小时窗：只剩最近一条，但更早的代内记录仍在，按钮可继续展开。
  let view = load(24);
  let texts = view.messages.map((m) => String(m.text || ""));
  assert.ok(texts.some((t) => t.includes("代内最近一段")));
  assert.ok(!texts.some((t) => t.includes("代内中段")));
  assert.equal(view.has_older, true, "24 小时窗之前仍有当前代记录，应能继续展开");

  // 第一次展开到 48 小时：取回 30 小时前的中段，50 小时前的最早一段仍在窗外。
  view = load(48);
  texts = view.messages.map((m) => String(m.text || ""));
  assert.ok(texts.some((t) => t.includes("代内中段")));
  assert.ok(!texts.some((t) => t.includes("代内最早一段")));
  assert.equal(view.has_older, true, "48 小时窗之前仍有当前代记录，应能继续展开");

  // 第二次展开到 72 小时：窗口覆盖当前代起点，代内三条全部取回，has_older 到底。
  view = load(72);
  texts = view.messages.map((m) => String(m.text || ""));
  assert.ok(texts.some((t) => t.includes("代内最早一段")));
  assert.ok(texts.some((t) => t.includes("代内中段")));
  assert.ok(texts.some((t) => t.includes("代内最近一段")));
  assert.equal(view.has_older, false, "已覆盖到当前会话代起点，不应再提示展开");
  assert.ok(!texts.some((t) => t.includes("上一代消息")), "会话边界之前的上一代记录任何窗口都不得加载");
});
