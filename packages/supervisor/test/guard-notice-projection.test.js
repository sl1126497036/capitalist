/**
 * 监工权限通知的投影降噪：自动裁决的批准通知（notice=guard、audience=worker、正文为批准）
 * 按派单聚合为一条摘要，不再逐条投影为气泡；拒绝通知仍逐条显示，投递记录不变。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {BoardServer} = require("../dist/api/board/BoardServer.js");

const THREAD = "x10-1";

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-guard-note-"));
  for (const d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", "history", ".root"]) {
    mkdirSync(join(root, ".capitalist", d), {recursive: true});
  }
  return root;
}

function seedDispatch(root) {
  const at = new Date(Date.now() - 30 * 60_000).toISOString();
  writeFileSync(
    join(root, ".capitalist", "inbox", "dispatch.jsonl"),
    JSON.stringify({shard: "", stage: "S0", title: "只读探测", id: "10-1", lineage: "10-1", attempt: 1, at, status: "claimed", action: "核对工具链", worker: "10-P1"}) + "\n",
  );
  seedWorker(root, "10-P1", "10-1", at);
}

function seedWorker(root, id, dispatch, startedAt) {
  const log = join(root, ".capitalist", "workers", id, "output.log");
  mkdirSync(join(root, ".capitalist", "workers", id), {recursive: true});
  writeFileSync(log, "探测输出\n");
  writeFileSync(
    join(root, ".capitalist", "workers", id, "record.json"),
    JSON.stringify({
      id,
      host: "claude",
      pid: process.pid,
      session: id,
      dispatch,
      stage: "S0",
      shard: "",
      started_at: startedAt,
      heartbeat_at: startedAt,
      heartbeat_ts: Date.now() / 1000,
      status: "running",
      exit_code: null,
      log,
    }),
  );
  const index = join(root, ".capitalist", ".root", "index.jsonl");
  let rows = [];
  try {
    rows = readFileSync(index, "utf8").split("\n").filter(Boolean);
  } catch {
    // 索引尚未创建。
  }
  rows.push(JSON.stringify({id}));
  writeFileSync(index, `${rows.join("\n")}\n`);
}

// 两条批准 + 一条拒绝，均归属同一派单；批准应聚合，拒绝应逐条。
function seedGuardNotices(root) {
  const mk = (text) => ({
    at: new Date(Date.now() - 20 * 60_000).toISOString(),
    at_ts: (Date.now() - 20 * 60_000) / 1000,
    type: "direct",
    text,
    audience: "worker",
    via: "capitalist",
    notice: "guard",
    target: "10-1",
    lineage: "10-1",
    shard: "",
    thread: THREAD,
    consumed: true,
    consumed_by: "10-1",
  });
  const rows = [
    mk("【权限已批准】\n/tmp/outside/a.txt\n本派单内同命令可直接重试。"),
    mk("【权限已批准】\n/usr/libexec/java_home\n本派单内同命令可直接重试。"),
    mk("【权限被拒】\n/etc/passwd\n理由：与派单目标无关"),
  ];
  writeFileSync(join(root, ".capitalist", "ledger", "direct.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

async function withBoard(root, fn) {
  const served = await BoardServer.of().serveBoard({root, port: 7942, maxPortTries: 20, out: () => {}});
  try {
    return await fn(served, root);
  } finally {
    served.close();
  }
}

async function threadMessages(served, root) {
  const key = readFileSync(join(root, ".capitalist", "board", "key"), "utf8").trim();
  const base = new URL(served.url);
  const res = await fetch(`${base.origin}/api/thread?id=${encodeURIComponent(THREAD)}&limit=300`, {
    headers: {cookie: `supervisor_board_key=${key}`, "x-capitalist-client": "board", origin: base.origin},
  });
  assert.strictEqual(res.status, 200, `/api/thread 应 200：${res.status}`);
  return (await res.json()).messages || [];
}

test("批准通知按派单聚合为摘要，拒绝通知仍逐条显示", async () => {
  const root = scratch();
  seedDispatch(root);
  seedGuardNotices(root);
  await withBoard(root, async (served) => {
    const msgs = await threadMessages(served, root);
    const says = msgs.filter((m) => m.kind === "say");
    const summary = msgs.find((m) => m.event === "guard_auto_approved" && String(m.text).includes("本派单已自动批准 2 次权限申请"));

    // 两条批准合并为一条事件卡，不再逐条出现气泡。
    assert.ok(summary, "应有一条聚合摘要，注明批准次数");
    assert.strictEqual(summary.kind, "verdict", "自动批准汇总按事件卡投影，不属于对话层消息气泡");
    assert.strictEqual(summary.role, "supervisor");
    assert.ok(
      !says.some((m) => String(m.text).includes("【权限已批准】")),
      "批准通知不得再逐条投影为气泡",
    );
    // 拒绝通知仍逐条显示，以说明进程停止原因。
    assert.ok(
      says.some((m) => String(m.text).includes("【权限被拒】")),
      "拒绝通知应保留气泡",
    );
  });
});
