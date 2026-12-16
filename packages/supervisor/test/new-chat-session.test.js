/** 清空任务卡与新建会话是两条互不触发的路径，监工流以会话边界截断。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {SupervisorLogService} = require("../dist/service/board/message/SupervisorLogService.js");

const {COMMAND_ACTIONS} = require("../dist/service/board/command/CommandRouterService.js");
const {CommandRouterService} = require("../dist/service/board/command/CommandRouterService.js");

const {ReloadPathsModel} = require("../dist/model/context/ReloadPathsModel.js");
const {ReloadCompareService} = require("../dist/service/context/ReloadCompareService.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-session-"));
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

function eventsPath(root) {
  return join(root, ".capitalist", "ledger", "events.jsonl");
}

function writeEvents(root, rows) {
  writeFileSync(eventsPath(root), rows.map((r) => `${JSON.stringify(r)}\n`).join(""), "utf8");
}

function readEvents(root) {
  const file = eventsPath(root);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function sessionIdOf(root) {
  const file = join(root, ".capitalist", "reload", "session.json");
  if (!existsSync(file)) return "";
  try {
    return String(JSON.parse(readFileSync(file, "utf8")).session_id || "");
  } catch {
    return "";
  }
}

test("新建会话后监工流不返回上一代消息", () => {
  const root = sandbox();
  const old = new Date(Date.now() - 60_000).toISOString();
  const boundary = new Date(Date.now() - 30_000).toISOString();
  const fresh = new Date(Date.now() - 10_000).toISOString();
  writeEvents(root, [
    {event: "supervisor_chat_ask", at: old, msg_id: "1-U2S-1763700000001", text: "上一代的问题"},
    {event: "chat_session_new", at: boundary, session: "s-new"},
    {event: "supervisor_chat_ask", at: fresh, msg_id: "1-U2S-1763700000002", text: "这一代的问题"},
  ]);

  const log = SupervisorLogService.of().buildSupervisorLog(root, {limit: 50, hours: 6});
  const texts = log.messages.map((m) => String(m.text || ""));

  assert.ok(texts.some((t) => t.includes("这一代的问题")), "边界之后的消息必须显示");
  assert.ok(!texts.some((t) => t.includes("上一代的问题")), "边界之前的消息不得显示");
  assert.equal(log.has_older, false, "边界之外不属于当前会话，不提供展开更早消息的入口");
});

test("new-session 换代并写入会话边界事件", () => {
  const root = sandbox();
  writeEvents(root, [{
    event: "supervisor_chat_ask",
    at: new Date().toISOString(),
    msg_id: "1-U2S-1763700000003",
    text: "旧会话"
  }]);

  const r = CommandRouterService.of().runCommand(root, {action: "new-session"});
  assert.equal(r.ok, true);
  const session = sessionIdOf(root);
  assert.ok(session, "会话 id 必须落盘");
  assert.equal(r.session, session);

  const boundary = readEvents(root).filter((e) => e.event === "chat_session_new");
  assert.equal(boundary.length, 1, "只写一条边界事件");
  assert.equal(boundary[0].session, session);
});

test("清空任务卡不换监工会话，也不改对话记录", () => {
  const root = sandbox();
  CommandRouterService.of().runCommand(root, {action: "new-session"});
  const session = sessionIdOf(root);
  writeEvents(root, [
    ...readEvents(root),
    {event: "supervisor_chat_ask", at: new Date().toISOString(), msg_id: "1-U2S-1763700000004", text: "保留这句话"},
  ]);

  const r = CommandRouterService.of().runCommand(root, {action: "clear-threads", bucket: "all"});
  assert.equal(r.ok, true);
  assert.equal(sessionIdOf(root), session, "清空不得换会话");
  assert.ok(existsSync(eventsPath(root)), "事件流属于监工对话，不得归档");
  assert.ok(readEvents(root).some((e) => String(e.text || "").includes("保留这句话")));
  assert.ok(!String(r.effective || "").includes("新会话"), "答复不再提示会话已更换");
});

test("new-session 是工作进程允许执行的命令", () => {
  assert.ok(COMMAND_ACTIONS.has("new-session"));
});

test("new-session 不将上一代压缩简报带入新会话", () => {
  const root = sandbox();
  writeFileSync(ReloadPathsModel.of().contextPath(root), "## 未完成\n旧摘要：这一条不该进新会话\n", "utf8");
  assert.match(ReloadCompareService.of().reloadBrief(root), /旧摘要/, "前置：简报存在时会被注入");

  const r = CommandRouterService.of().runCommand(root, {action: "new-session"});
  assert.equal(r.ok, true);
  const after = ReloadCompareService.of().reloadBrief(root);
  assert.ok(!after.includes("旧摘要"), "新会话不继承上一代摘要");
  assert.match(after, /历史结论/, "只留代次标记，现状以记录与任务根为准");
});

test("new-session 关闭上一代无归属的问题", () => {
  const root = sandbox();
  const qa = join(root, ".capitalist", "inbox", "qa.jsonl");
  writeFileSync(
    qa,
    [
      {type: "ask", id: "Q1", status: "open", at: new Date().toISOString(), text: "上一代监工的提问"},
      {type: "ask", id: "Q2", status: "open", at: new Date().toISOString(), text: "派单上的提问", dispatch: "D-1"},
    ]
      .map((r) => `${JSON.stringify(r)}\n`)
      .join(""),
    "utf8",
  );

  const r = CommandRouterService.of().runCommand(root, {action: "new-session"});
  assert.equal(r.ok, true);
  assert.equal(r.asks, 1, "只关闭无归属的问题");
  const rows = readFileSync(qa, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  assert.equal(rows.find((x) => x.id === "Q1").closed_reason, "session_rotated");
  assert.equal(rows.find((x) => x.id === "Q2").status, "open", "带派单的问题保留");
  assert.ok(String(r.effective).includes("关闭上一代遗留问题 1 个"));
});
