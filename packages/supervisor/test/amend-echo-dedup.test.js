const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {BoardServer} = require("../dist/api/board/BoardServer.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const AMEND_TEXT = "顶栏要用中文";
/* 会话 id 取派单所在会话键（有分片时为分片名），看板与投影按同一键认领消息。 */
const THREAD = "s1";

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-amenddedup-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  mkdirSync(join(root, ".capitalist", "workers"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "runtime"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "ledger"), {recursive: true});
  mkdirSync(join(root, ".capitalist", ".root"), {recursive: true});
  return root;
}

function seed(root, {reply, dispatchText = AMEND_TEXT}) {
  const at = new Date().toISOString();
  writeFileSync(
    join(root, ".capitalist", "inbox", "dispatch.jsonl"),
    JSON.stringify({
      id: "D-test1",
      at,
      stage: "u6",
      shard: "s1",
      action: "改一版界面",
      status: "claimed",
      worker: "W-test1"
    }) + "\n",
  );
  /* 追加插话：看板气泡仅取自 direct.jsonl，监工调度指令通道（supervisor-direct.jsonl）不进入会话流。 */
  writeFileSync(
    join(root, ".capitalist", "ledger", "direct.jsonl"),
    JSON.stringify({
      id: "19-S2W-1765000000000",
      at,
      at_ts: Date.now() / 1000,
      type: "direct",
      /* 追加原文：真实记录不带 amend 前缀，收件人为工作进程，动作随记录落盘。 */
      text: AMEND_TEXT,
      action: "amend",
      audience: "worker",
      via: "capitalist",
      target: "D-test1",
      shard: "s1",
      lineage: "D-test1",
      consumed: true,
    }) + "\n",
  );
  LedgerModel.of().recordEvent(root, "supervisor_reply", {
    ask: "顶栏要用中文",
    reply,
    want: "",
    applied: "已执行 amend：顶栏要用中文",
    acted: true,
    dispatch_text: dispatchText,
    thread: THREAD,
    from: "supervisor",
  });
  /* 结构记录：对话层 amend 落成后 loop 执行时记的事件，投影成“派单 X 追加内容：…”。 */
  LedgerModel.of().recordEvent(root, "directive_amended", {
    dispatch: "D-test1",
    stage: "u6",
    shard: "s1",
    status: "claimed",
    text: AMEND_TEXT,
  });
}

async function supervisorSays(served, root) {
  const key = readFileSync(join(root, ".capitalist", "board", "key"), "utf8").trim();
  const base = new URL(served.url);
  const res = await fetch(`${base.origin}/api/thread?id=${encodeURIComponent(THREAD)}&limit=300`, {
    headers: {cookie: `supervisor_board_key=${key}`, "x-capitalist-client": "board", origin: base.origin},
  });
  assert.strictEqual(res.status, 200, `/api/thread 应 200：${res.status}`);
  const d = await res.json();
  /* 过滤监工侧的追加气泡和结构记录，用于断言去重后只保留一张卡片。 */
  return (d.messages || []).filter(
    (m) => m.role === "supervisor" && (m.kind === "say" || m.kind === "verdict"),
  );
}

async function withBoard(root, fn) {
  const served = await BoardServer.of().serveBoard({
    root, port: 7919, maxPortTries: 20, out: () => {
    }
  });
  try {
    return await fn(served, root);
  } finally {
    served.close();
  }
}

test("amend 结构记录不再单独展示：仅保留追加气泡", async () => {
  const root = scratch();
  try {
    seed(root, {reply: `已把这条追加给在途单：${AMEND_TEXT}`});
    await withBoard(root, async (served, root2) => {
      const says = await supervisorSays(served, root2);
      assert.equal(says.length, 1, `同一次追加仅保留一张卡片，实际：${says.map((m) => `${m.kind}｜${m.text}`).join("／")}`);
      assert.equal(says[0].kind, "say", "保留的是追加气泡");
      assert.ok(says[0].text.includes(AMEND_TEXT), `气泡正文应是追加原文，实际：${says[0].text}`);
      assert.ok(
        says.every((m) => !m.text.includes("追加内容")),
        `结构记录不得同时显示，实际：${says.map((m) => m.text).join("｜")}`,
      );
      assert.ok(
        says.every((m) => !m.text.includes("已把这条追加给在途单")),
        `复述叙述不得再显示，实际：${says.map((m) => m.text).join("｜")}`,
      );
    });
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("amend 叙述的补充说明并入追加气泡，不单独显示", async () => {
  const root = scratch();
  try {
    seed(root, {reply: `${AMEND_TEXT}。另外输入框占位文案也要换`});
    await withBoard(root, async (served, root2) => {
      const says = await supervisorSays(served, root2);
      assert.strictEqual(says.length, 1, `补充说明不得单独成条，实际：${says.map((m) => m.text).join("｜")}`);
      assert.ok(
        says[0].text.includes("另外输入框占位文案也要换"),
        `补充说明应并入追加气泡，实际：${says[0].text}`,
      );
    });
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("转告正文带任务编号前缀时，补充说明仍并入追加气泡", async () => {
  const root = scratch();
  try {
    seed(root, {
      reply: `${AMEND_TEXT}；未达标的差距须如实记录。`,
      dispatchText: `#03 ${AMEND_TEXT}`,
    });
    await withBoard(root, async (served, root2) => {
      const says = await supervisorSays(served, root2);
      assert.strictEqual(says.length, 1, `补充说明不得单独成条，实际：${says.map((m) => `${m.id}｜${m.text}`).join("／")}`);
      assert.ok(
        says[0].text.includes("未达标的差距须如实记录"),
        `补充说明应并入追加气泡，实际：${says[0].text}`,
      );
      assert.strictEqual(
        String(says[0].text).split(AMEND_TEXT).length - 1,
        1,
        `带编号前缀的正文不得重复出现，实际：${says[0].text}`,
      );
      assert.ok(
        !String(says[0].id).includes("S2U"),
        "并入后不得再留一条监工回复消息",
      );
    });
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("增量取数不重复下发已并入追加气泡的补充说明", async () => {
  const root = scratch();
  try {
    seed(root, {
      reply: `${AMEND_TEXT}；未达标的差距须如实记录。`,
      dispatchText: `#03 ${AMEND_TEXT}`,
    });
    await withBoard(root, async (served, root2) => {
      const key = readFileSync(join(root2, ".capitalist", "board", "key"), "utf8").trim();
      const base = new URL(served.url);
      const headers = {cookie: `supervisor_board_key=${key}`, "x-capitalist-client": "board", origin: base.origin};
      const fullRes = await fetch(`${base.origin}/api/thread?id=${encodeURIComponent(THREAD)}&limit=300`, {headers});
      assert.strictEqual(fullRes.status, 200);
      const full = await fullRes.json();
      assert.equal(full.truncated, false, "完整返回时不应标记截断");
      const incRes = await fetch(
        `${base.origin}/api/thread?id=${encodeURIComponent(THREAD)}&limit=300&since=${encodeURIComponent(full.next_since)}`,
        {headers},
      );
      assert.strictEqual(incRes.status, 200);
      const inc = await incRes.json();
      assert.equal(inc.truncated, false, "增量未超过上限时不应标记截断");
      assert.ok(
        !(inc.messages || []).some((m) => String(m.id).includes("S2U")),
        `增量不得再下发对话层残句，实际：${(inc.messages || []).map((m) => `${m.id}｜${m.text}`).join("／")}`,
      );
      assert.ok(
        !(inc.messages || []).some((m) => String(m.id) === "19-S2W-1765000000000"),
        "已并入补充说明的追加气泡不得每轮增量重复下发",
      );
      assert.equal(inc.next_since, full.next_since, "无新增时游标应保持不动，避免反复触发全量取数");
    });
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

const DISPATCH_BODY = "改一版界面";

function seedDispatch(root, {reply}) {
  const at = new Date().toISOString();
  writeFileSync(
    join(root, ".capitalist", "inbox", "dispatch.jsonl"),
    JSON.stringify({
      id: "D-test1",
      at,
      stage: "u6",
      shard: "s1",
      action: DISPATCH_BODY,
      status: "claimed",
      worker: "W-test1",
    }) + "\n",
  );
  LedgerModel.of().recordEvent(root, "supervisor_reply", {
    ask: DISPATCH_BODY,
    reply,
    want: "",
    applied: "已加入队列",
    acted: true,
    dispatch_text: DISPATCH_BODY,
    directive: "SD-test1",
    thread: THREAD,
    from: "supervisor",
  });
}

test("dispatch 叙述并入派单卡，不单独显示", async () => {
  const root = scratch();
  try {
    seedDispatch(root, {reply: `${DISPATCH_BODY}。另外把输入区的变量名统一成 paneHint`});
    await withBoard(root, async (served, root2) => {
      const key = readFileSync(join(root2, ".capitalist", "board", "key"), "utf8").trim();
      const base = new URL(served.url);
      const res = await fetch(`${base.origin}/api/thread?id=${encodeURIComponent(THREAD)}&limit=300`, {
        headers: {cookie: `supervisor_board_key=${key}`, "x-capitalist-client": "board", origin: base.origin},
      });
      assert.strictEqual(res.status, 200);
      const d = await res.json();
      const msgs = d.messages || [];

      const cards = msgs.filter((m) => m.kind === "dispatch");
      assert.strictEqual(cards.length, 1, `派单卡应有且只有一条，实际 ${cards.length} 条`);
      assert.ok(
        cards[0].text.includes("另外把输入区的变量名统一成 paneHint"),
        `补充说明应并入派单卡，实际“${cards[0].text}”`,
      );
      assert.ok(
        msgs.every((m) => !(m.role === "supervisor" && m.kind === "say" && m.text.includes("变量名"))),
        `叙述不得单独显示，实际：${msgs.filter((m) => m.kind === "say").map((m) => m.text).join("｜")}`,
      );
    });
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
