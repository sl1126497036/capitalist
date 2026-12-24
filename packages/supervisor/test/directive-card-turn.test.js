const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync, rmSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {MessageStreamService} = require("../dist/service/board/message/MessageStreamService.js");
const {SupervisorLogService} = require("../dist/service/board/message/SupervisorLogService.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-cardturn-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) {
    mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  }
  return root;
}

test("追加卡片带本轮用户消息号 turn，不再挂指令编号 link", () => {
  const root = scratch();
  try {
    const at = new Date().toISOString();
    const userMsgId = "19-U2S-1765000000000";
    const supervisorDirectId = "19-S2W-1765000000001";
    const directId = "19-S2W-1765000000002";
    writeFileSync(
      join(root, ".capitalist", "inbox", "dispatch.jsonl"),
      JSON.stringify({id: "D-test1", at, stage: "u6", shard: "s1", action: "改一版界面", status: "claimed", worker: "W-test1"}) + "\n",
    );
    writeFileSync(
      join(root, ".capitalist", "ledger", "supervisor-direct.jsonl"),
      JSON.stringify({id: supervisorDirectId, at, at_ts: Date.now() / 1000, action: "amend", arg: "#19 顶栏要用中文", via: "capitalist", msg_id: userMsgId, consumed: true}) + "\n",
    );
    writeFileSync(
      join(root, ".capitalist", "ledger", "direct.jsonl"),
      JSON.stringify({id: directId, at, at_ts: Date.now() / 1000, type: "direct", text: "顶栏要用中文", action: "amend", audience: "worker", via: "capitalist", msg_id: userMsgId, target: "D-test1", shard: "s1", lineage: "D-test1", consumed: true}) + "\n",
    );
    const page = MessageStreamService.of().messages(root, "s1", "", {limit: 300});
    const card = page.messages.find((m) => m.id === directId);
    assert.ok(card, "应投影出追加卡片");
    assert.equal(card.turn, userMsgId, "卡片 turn 应指向本轮用户消息号");
    assert.equal(card.link, undefined, "不再借用 link 字段");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("派单卡带触发消息号 turn（取 src_msg）", () => {
  const root = scratch();
  try {
    const at = new Date().toISOString();
    const userMsgId = "19-U2S-1765000000100";
    writeFileSync(
      join(root, ".capitalist", "inbox", "dispatch.jsonl"),
      JSON.stringify({id: "D-test2", at, stage: "u6", shard: "s2", action: "新派一单", status: "claimed", worker: "W-test2", src_msg: userMsgId, src_msgs: [userMsgId]}) + "\n",
    );
    const page = MessageStreamService.of().messages(root, "s2", "", {limit: 300});
    const card = page.messages.find((m) => m.kind === "dispatch" && m.id === "D-test2");
    assert.ok(card, "应投影出派单卡");
    assert.equal(card.turn, userMsgId, "派单卡 turn 应指向触发消息号");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("同编号对话与指令卡合并：后条的 turn 不被吞掉", () => {
  const merged = SupervisorLogService.of().mergeSameMsg([
    {id: "19-S2W-1765000000300", at: "2026-01-01T00:00:00.000Z", role: "supervisor", kind: "say", text: "同一句", status: "", tool: "", cmd: ""},
    {id: "19-S2W-1765000000300", at: "2026-01-01T00:00:00.000Z", role: "supervisor", kind: "say", text: "同一句", status: "pending", turn: "19-U2S-1765000000199", tool: "", cmd: ""},
  ]);
  assert.equal(merged.length, 1, "同编号合并为一条");
  assert.equal(merged[0].turn, "19-U2S-1765000000199", "指令卡的 turn 必须保留");
  assert.equal(merged[0].status, "pending", "执行状态仍以指令卡为准");
});

test("监工面板指令卡带触发消息号 turn（取 msg_id）", () => {
  const root = scratch();
  try {
    const userMsgId = "19-U2S-1765000000200";
    const w = DirectService.of().appendSupervisorDirective(root, {
      action: "amend",
      arg: "#19 顶栏要用中文",
      confirm: true,
      via: "capitalist",
      msg_id: userMsgId,
    });
    assert.ok(w.ok, w.ok ? "" : w.error);
    const log = SupervisorLogService.of().buildSupervisorLog(root, {limit: 100, hours: 1});
    const card = log.messages.find((m) => m.id === w.rec.id);
    assert.ok(card, "应投影出监工指令卡");
    assert.equal(card.turn, userMsgId, "指令卡 turn 应指向本轮用户消息号");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
