/**
 * 权限记录接口：看板“权限记录”读取历史申请与裁决明细。
 *
 * 记录按最近发生时间倒序（已裁决取裁决时间，未裁决取申请时间），
 * 保留申请事由、裁决方、裁决说明与替代做法，供聚合气泡的明细弹窗查看。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {BoardServer} = require("../dist/api/board/BoardServer.js");

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-guard-history-"));
  for (const d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", "history", ".root"]) {
    mkdirSync(join(root, ".capitalist", d), {recursive: true});
  }
  return root;
}

function seedHistory(root) {
  const rows = [
    {
      type: "request",
      id: "20-G-1798378188615",
      at: "2026-12-27T13:29:48.615Z",
      at_ts: 1798378188.615,
      kind: "search",
      action: "read",
      tool: "grep",
      command: "grep -n artifactId pom.xml",
      paths: ["/root/pom.xml"],
      worker: "20-P2",
      dispatch: "20-1",
    },
    {
      type: "reason",
      id: "20-G-1798378188615",
      at_ts: 1798378190.0,
      reason: "核对模块依赖",
      paths: ["/root/pom.xml"],
    },
    {
      type: "decision",
      id: "20-G-1798378188615",
      at_ts: 1798378199.351,
      verdict: "allow",
      by: "supervisor",
      why: "只读核对依赖",
      alternative: "",
      scope: "dispatch",
    },
    {
      type: "request",
      id: "19-G-1798365600000",
      at: "2026-12-27T10:00:00.000Z",
      at_ts: 1798365600,
      kind: "delete",
      action: "delete",
      tool: "Bash",
      command: "rm -rf /tmp/old",
      paths: ["/tmp/old"],
      worker: "19-P1",
      dispatch: "19-1",
    },
    {
      type: "decision",
      id: "19-G-1798365600000",
      at_ts: 1798365660,
      verdict: "deny",
      by: "user",
      why: "与派单目标无关",
      alternative: "改为只读查看",
    },
  ];
  rows.push(
    {
      type: "request",
      id: "20-G-1798378999999",
      at: "2026-12-27T13:43:19.999Z",
      at_ts: 1798378999.999,
      kind: "outside",
      action: "read",
      tool: "Read",
      command: "cat /tmp/readme",
      paths: ["/tmp/readme"],
      worker: "20-P2",
      dispatch: "20-1",
    },
    {
      type: "request",
      id: "20-G-1798378000000",
      at: "2026-12-27T13:26:40.000Z",
      at_ts: 1798378000,
      kind: "search",
      action: "read",
      tool: "grep",
      command: "grep -n artifactId pom.xml",
      paths: ["/root/pom.xml"],
      worker: "20-P2",
      dispatch: "20-1",
    },
  );
  writeFileSync(
    join(root, ".capitalist", "inbox", "dispatch.jsonl"),
    `${JSON.stringify({id: "20-1", at: "2026-12-27T13:00:00.000Z", action: "调研", status: "claimed"})}\n`,
  );
  writeFileSync(
    join(root, ".capitalist", "guard", "requests.jsonl"),
    `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
  );
}

test("权限记录接口：返回申请与裁决明细，按最近时间倒序", async () => {
  const root = scratch();
  seedHistory(root);
  const served = await BoardServer.of().serveBoard({root, port: 7943, maxPortTries: 20, out: () => {}});
  try {
    const key = readFileSync(join(root, ".capitalist", "board", "key"), "utf8").trim();
    const base = new URL(served.url);
    const res = await fetch(`${base.origin}/api/guard/history`, {
      headers: {cookie: `supervisor_board_key=${key}`, "x-capitalist-client": "board", origin: base.origin},
    });
    assert.strictEqual(res.status, 200, `/api/guard/history 应 200：${res.status}`);
    const body = await res.json();
    const records = body.records || [];
    assert.strictEqual(records.length, 4);

    const recent = records.find((r) => r.id === "20-G-1798378188615");
    assert.strictEqual(recent.id, "20-G-1798378188615");
    assert.strictEqual(recent.status, "allowed");
    assert.strictEqual(recent.by, "supervisor");
    assert.strictEqual(recent.reason, "核对模块依赖");
    assert.strictEqual(recent.why, "只读核对依赖");
    assert.strictEqual(recent.scope, "dispatch");
    assert.strictEqual(recent.dispatch, "20-1");

    const unreasoned = records.find((r) => r.id === "20-G-1798378999999");
    assert.strictEqual(unreasoned.status, "void");
    assert.strictEqual(unreasoned.why, "未提交理由，申请已作废");

    const searchOpen = records.find((r) => r.id === "20-G-1798378000000");
    assert.strictEqual(searchOpen.status, "open");

    const older = records.find((r) => r.id === "19-G-1798365600000");
    assert.strictEqual(older.status, "denied");
    assert.strictEqual(older.by, "user");
    assert.strictEqual(older.why, "与派单目标无关");
    assert.strictEqual(older.alternative, "改为只读查看");

    // 工作进程页按任务号取记录，仅返回本任务的申请，不混入其他任务。
    const scopedRes = await fetch(`${base.origin}/api/guard/history?task=20`, {
      headers: {cookie: `supervisor_board_key=${key}`, "x-capitalist-client": "board", origin: base.origin},
    });
    assert.strictEqual(scopedRes.status, 200);
    const scoped = await scopedRes.json();
    assert.deepStrictEqual((scoped.records || []).map((r) => r.id), ["20-G-1798378999999", "20-G-1798378188615", "20-G-1798378000000"]);

    // 界面任务号补零显示（`#04`），与记录前缀（`4-`）仍可匹配。
    const paddedRes = await fetch(`${base.origin}/api/guard/history?task=020`, {
      headers: {cookie: `supervisor_board_key=${key}`, "x-capitalist-client": "board", origin: base.origin},
    });
    assert.strictEqual(paddedRes.status, 200);
    const padded = await paddedRes.json();
    assert.deepStrictEqual((padded.records || []).map((r) => r.id), ["20-G-1798378999999", "20-G-1798378188615", "20-G-1798378000000"]);
  } finally {
    served.close();
  }
});
