/**
 * 同一任务的重派共用一条会话：三轮的派单卡、过程与问答要按时间连续显示在同一条会话里。
 *
 * 会话以任务号标识，重派不会产生新任务。若只显示最新一轮，前几轮内容看不到，
 * 历史答复也会因缺少上下文难以理解。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {BoardServer} = require("../dist/api/board/BoardServer.js");

// 三轮派单的会话键：无分片时取派生链尾号，重派沿用首个派单的派生链。
const THREAD = "x3-1";

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-rounds-"));
  for (const d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", "history", ".root"]) {
    mkdirSync(join(root, ".capitalist", d), {recursive: true});
  }
  return root;
}

// 一个任务派过三轮：首轮重开、次轮完成后重派，第三轮运行中。
function seedRounds(root) {
  const at = (min) => new Date(Date.now() - min * 60_000).toISOString();
  const rows = [
    {id: "3-1", lineage: "3-1", attempt: 1, at: at(30), status: "failed", action: "第一轮：把事做一半", done_at: at(27)},
    {id: "3-2", lineage: "3-1", attempt: 2, at: at(26), status: "failed", action: "第二轮：接着做", done_at: at(23)},
    {id: "3-3", lineage: "3-1", attempt: 3, at: at(22), status: "claimed", action: "第三轮：收尾", worker: "3-P3"},
    // 另一件任务：派生链不同，不能出现在这条会话里。
    {id: "7-1", lineage: "7-1", attempt: 1, at: at(20), status: "open", title: "另一件事", action: "不相干的事"},
  ];
  writeFileSync(
    join(root, ".capitalist", "inbox", "dispatch.jsonl"),
    rows.map((r) => JSON.stringify({shard: "", stage: "S0", title: "同一件事", ...r})).join("\n") + "\n",
  );
  seedWorker(root, "3-P1", "3-1", at(30), "第一轮的输出");
  seedWorker(root, "3-P3", "3-3", at(22), "第三轮的输出");
}

function seedWorker(root, id, dispatch, startedAt, output) {
  const log = join(root, ".capitalist", "workers", id, "output.log");
  mkdirSync(join(root, ".capitalist", "workers", id), {recursive: true});
  writeFileSync(log, `${output}\n`);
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
      status: dispatch === "3-3" ? "running" : "exited",
      exit_code: dispatch === "3-3" ? null : 0,
      log,
    }),
  );
  const index = join(root, ".capitalist", ".root", "index.jsonl");
  const rows = [];
  try {
    for (const line of readFileSync(index, "utf8").split("\n").filter(Boolean)) rows.push(line);
  } catch {
    // 索引尚未创建：首次写入。
  }
  rows.push(JSON.stringify({id}));
  writeFileSync(index, `${rows.join("\n")}\n`);
}

// 首轮产生的答复：监工对工作进程提问的回复，随第二轮启动注入。
function seedReply(root) {
  const at = new Date(Date.now() - 27 * 60_000).toISOString();
  writeFileSync(
    join(root, ".capitalist", "ledger", "direct.jsonl"),
    JSON.stringify({
      at,
      at_ts: Date.parse(at) / 1000,
      type: "direct",
      text: "答复：测试问题已关闭，按已关闭状态收尾",
      audience: "worker",
      via: "capitalist",
      target: "3-1",
      lineage: "3-1",
      shard: "",
      thread: THREAD,
      consumed: true,
      consumed_by: "3-2",
    }) + "\n",
  );
}

async function withBoard(root, fn) {
  const served = await BoardServer.of().serveBoard({root, port: 7941, maxPortTries: 20, out: () => {}});
  try {
    return await fn(served, root);
  } finally {
    served.close();
  }
}

async function threadMessages(served, root, id = THREAD) {
  const key = readFileSync(join(root, ".capitalist", "board", "key"), "utf8").trim();
  const base = new URL(served.url);
  const res = await fetch(`${base.origin}/api/thread?id=${encodeURIComponent(id)}&limit=300`, {
    headers: {cookie: `supervisor_board_key=${key}`, "x-capitalist-client": "board", origin: base.origin},
  });
  assert.strictEqual(res.status, 200, `/api/thread 应 200：${res.status}`);
  return (await res.json()).messages || [];
}

test("同一任务的三轮派单都在同一条会话里，按时间连续排列", async () => {
  const root = scratch();
  seedRounds(root);
  seedReply(root);
  await withBoard(root, async (served) => {
    const msgs = await threadMessages(served, root);
    const cards = msgs.filter((m) => m.kind === "dispatch").map((m) => m.id);
    assert.deepStrictEqual(cards, ["3-1", "3-2", "3-3"], "三轮派单卡都要在，且按轮次排列");

    // 答复发生在两轮之间，排在首轮与第二轮派单卡之间。
    const at = (id) => msgs.findIndex((m) => m.kind === "dispatch" && m.id === id);
    const reply = msgs.findIndex((m) => m.kind === "say" && String(m.text).includes("测试问题已关闭"));
    assert.ok(reply >= 0, "应显示首轮产生的答复");
    assert.ok(reply > at("3-1") && reply < at("3-2"), `答复应落在首轮与次轮之间：${reply}`);
  });
});

test("各轮次的过程都在：不因最新一轮换了进程而丢掉前几轮的输出", async () => {
  const root = scratch();
  seedRounds(root);
  await withBoard(root, async (served) => {
    const msgs = await threadMessages(served, root);
    const text = msgs.map((m) => String(m.text)).join("\n");
    assert.match(text, /第一轮的输出/, "应显示首轮执行过程");
    assert.match(text, /第三轮的输出/, "也应显示当前轮执行过程");
  });
});

test("另一件任务的派单不会被并进这条会话", async () => {
  const root = scratch();
  seedRounds(root);
  await withBoard(root, async (served) => {
    const msgs = await threadMessages(served, root);
    assert.ok(!msgs.some((m) => m.id === "7-1"), "任务之间上下文独立，另一任务的派单卡不得出现");
  });
});

test("旧轮次清理后展示对应的压缩摘要", async () => {
  const root = scratch();
  // 记录里只剩后两轮：3-1 已清空；折叠记录里仍统计着三轮。
  const at = (min) => new Date(Date.now() - min * 60_000).toISOString();
  writeFileSync(
    join(root, ".capitalist", "inbox", "dispatch.jsonl"),
    [
      {id: "3-2", lineage: "3-1", attempt: 2, at: at(26), status: "failed", action: "第二轮：接着做", done_at: at(23)},
      {id: "3-3", lineage: "3-1", attempt: 3, at: at(22), status: "claimed", action: "第三轮：收尾", worker: "3-P3"},
    ].map((r) => JSON.stringify({shard: "", stage: "S0", title: "同一件事", ...r})).join("\n") + "\n",
  );
  seedWorker(root, "3-P3", "3-3", at(22), "第三轮的输出");
  mkdirSync(join(root, ".capitalist", "history", "capitalist-3"), {recursive: true});
  writeFileSync(
    join(root, ".capitalist", "sessions", "capitalist-3.json"),
    JSON.stringify({base: "capitalist-3", current: "6d0f8f7c-1111-4222-8333-944455556666", gen: 1, sig: "", ctx_used: null, ctx_window: 300_000, at: at(21)}),
  );
  writeFileSync(
    join(root, ".capitalist", "history", "capitalist-3", "gen-0.json"),
    JSON.stringify({
      v: 1,
      fold_id: "f-3-0",
      lane: "capitalist-3",
      gen: 0,
      next_gen: 1,
      kind: "worker_lane",
      cause: "ctx_stale",
      at: at(21),
      window: {from: at(30), to: at(21)},
      items: [{type: "decision", text: "首轮已把接口改完，剩下收尾"}],
      metrics: {events: 10, dispatches: 3, chars: 800, dropped: 0},
      truncated: false,
      sources: [],
      rev: 1,
    }),
  );
  await withBoard(root, async (served) => {
    const msgs = await threadMessages(served, root);
    const compact = msgs.find((m) => m.event === "context_compacted");
    assert.ok(compact, "派单记录缺失对应轮次时，应显示压缩留痕");
    assert.match(String(compact.text), /距上次模型回复超过 1 小时/, "写明压缩原因");
    assert.match(String(compact.text), /首轮已把接口改完/, "显示压缩后的正文");
  });
});
test("按进程 id 或旧派单 id 打开，读到的仍是同一条会话", async () => {
  const root = scratch();
  seedRounds(root);
  await withBoard(root, async (served) => {
    for (const id of ["3-P3", "3-1"]) {
      const msgs = await threadMessages(served, root, id);
      const cards = msgs.filter((m) => m.kind === "dispatch").map((m) => m.id);
      assert.deepStrictEqual(cards, ["3-1", "3-2", "3-3"], `按 ${id} 打开也应是这条会话的三轮`);
    }
  });
});
