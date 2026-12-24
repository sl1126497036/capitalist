/**
 * 折叠阶段、手动重建动作与三个换代点的单测。
 *
 * 判据三条：换代后索引 +1 且新一代可用；折叠失败只记事件、不阻断换代；
 * 阶段在第一个 tick 补扫、收尾时集中处理。全部在临时任务根内进行，不启监工、不启看板。
 */

const test = require("node:test");
const assert = require("node:assert");
const {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {SessionLaneService} = require("../dist/service/judge/SessionLaneService.js");
const {ReloadContractService} = require("../dist/service/context/ReloadContractService.js");
const {BrainLaneService} = require("../dist/service/judge/BrainLaneService.js");
const {HistoryPhase} = require("../dist/service/loop/phases/HistoryPhase.js");
const historyPhase = {run: (ctx) => HistoryPhase.of().run(ctx)};
const {RebuildAction} = require("../dist/service/loop/actions/RebuildAction.js");
const {FoldModel} = require("../dist/model/record/FoldModel.js");
const {FoldQueryModel} = require("../dist/model/record/FoldQueryModel.js");
const {FoldService} = require("../dist/service/context/FoldService.js");
const T = "2026-11-26T13:00:00.000Z";

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), "cap-history-rot-"));
  const cap = join(root, ".capitalist");
  mkdirSync(join(cap, "inbox"), {recursive: true});
  mkdirSync(join(cap, "sessions"), {recursive: true});
  writeFileSync(
    join(cap, "inbox", "dispatch.jsonl"),
    `${JSON.stringify({id: "19-1", at: T, action: "落地折叠", status: "done", done_at: T, note: "已落盘"})}\n`,
    "utf8",
  );
  writeFileSync(
    join(cap, "sessions", "capitalist-19.json"),
    JSON.stringify({
      base: "capitalist-19",
      current: "uuid-0",
      gen: 0,
      sig: "",
      ctx_used: null,
      ctx_window: null,
      at: T
    }),
    "utf8",
  );
  /* 调度层一条：turns 已达上限，下一次调用即换代。 */
  mkdirSync(join(cap, "brain"), {recursive: true});
  writeFileSync(
    join(cap, "brain", "capitalist-brain-triage.json"),
    JSON.stringify({base: "capitalist-brain-triage", current: "brain-0", gen: 0, turns: 20, at: T}),
    "utf8",
  );
  return root;
}

function indexRows(root) {
  const file = join(root, ".capitalist", "history", "index.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function events(root) {
  const file = join(root, ".capitalist", "ledger", "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("工作进程换代：索引 +1，新一代可用且旧代不再续接", () => {
  const root = makeRoot();
  try {
    const n = SessionLaneService.of().rotateAllLanes(root, "ctx_full");
    assert.equal(n, 1);
    const st = SessionLaneService.of().readLane(root, "capitalist-19");
    assert.equal(st.gen, 1);
    assert.notEqual(st.current, "uuid-0");

    const rows = indexRows(root).filter((r) => r.fold_id === "capitalist-19:0");
    assert.equal(rows.length, 1, "换代后索引应加一行");
    assert.equal(rows[0].next_gen, 1);
    assert.ok(FoldModel.of().readFold(root, "capitalist-19", 0), "摘要可读");

    /* 再换代一次：新一代照常可用，旧代追加一行索引。 */
    SessionLaneService.of().rotateAllLanes(root, "ctx_full");
    const st2 = SessionLaneService.of().readLane(root, "capitalist-19");
    assert.equal(st2.gen, 2);
    assert.deepEqual(
      indexRows(root).filter((r) => r.lane === "capitalist-19").map((r) => r.fold_id).sort(),
      ["capitalist-19:0", "capitalist-19:1"],
    );
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("换会话只换仍在用的 lane：已清空归档的任务号不参与", () => {
  const root = makeRoot();
  try {
    /* 再加两条只剩会话记录、派单已归档的 lane：记录里查不到任务号。 */
    for (const no of ["20", "21"]) {
      writeFileSync(
        join(root, ".capitalist", "sessions", `capitalist-${no}.json`),
        JSON.stringify({
          base: `capitalist-${no}`,
          current: `uuid-${no}`,
          gen: 3,
          sig: "",
          ctx_used: null,
          ctx_window: null,
          at: T
        }),
        "utf8",
      );
    }
    assert.deepStrictEqual(
      [...SessionLaneService.of().basesInUse(root)].sort(),
      ["capitalist-19"],
      "在用判据只有「派单记录里还有这条任务号」",
    );

    const n = SessionLaneService.of().rotateAllLanes(root, "user_new_session");
    assert.equal(n, 1, "只换记录里还有派单的那条");
    assert.equal(SessionLaneService.of().readLane(root, "capitalist-19").gen, 1);
    assert.equal(SessionLaneService.of().readLane(root, "capitalist-20").gen, 3, "已归档的 lane 不动");
    assert.equal(SessionLaneService.of().readLane(root, "capitalist-21").gen, 3);

    const rotated = events(root).filter((e) => (e.event ?? e.kind) === "lane_rotated").map((e) => e.base);
    assert.deepStrictEqual(rotated, ["capitalist-19"], "也不应为已归档的 lane 写换代事件");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("折叠失败只记事件：换代照常完成，新一代可用", () => {
  const root = makeRoot();
  try {
    /* 用同名文件占住 history 目录，模拟写不进去。 */
    writeFileSync(join(root, ".capitalist", "history"), "occupied", "utf8");
    const n = SessionLaneService.of().rotateAllLanes(root, "ctx_full");
    assert.equal(n, 1, "折叠失败不阻断换代");
    const st = SessionLaneService.of().readLane(root, "capitalist-19");
    assert.equal(st.gen, 1);
    assert.ok(st.current);
    const failed = events(root).filter((e) => (e.event ?? e.kind) === "history_fold_failed");
    assert.ok(failed.length >= 1, "应记 history_fold_failed");
    assert.equal(failed[0].lane, "capitalist-19");
    assert.ok(String(failed[0].error ?? "").length <= 200);

    /* 恢复目录后再折叠同一代：补上，证明失败可重做。 */
    rmSync(join(root, ".capitalist", "history"), {force: true});
    const retry = new FoldService(root).foldLane("capitalist-19", 0, "ctx_full");
    assert.equal(retry.ok, true, retry.error);
    assert.ok(FoldModel.of().readFold(root, "capitalist-19", 0), "补折叠应成功");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("监工换代：reload 后在监工 lane 的索引加一行", () => {
  const root = makeRoot();
  try {
    mkdirSync(join(root, ".capitalist", "reload"), {recursive: true});
    writeFileSync(
      join(root, ".capitalist", "reload", "session.json"),
      JSON.stringify({gen: 0, session_id: "capitalist-chat-wabc123-c0", workspace: "abc123", at: T}),
      "utf8",
    );
    const rec = ReloadContractService.of().rotateChatSession(root, "reload", 0, T, "reload");
    assert.equal(rec.gen, 1);
    const rows = indexRows(root).filter((r) => r.lane === "capitalist-chat-wabc123");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].gen, 0);
    assert.equal(rows[0].cause, "reload");
    assert.equal(rows[0].kind, "supervisor_chat");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("调度层换代：brain_cap 后索引加一行", () => {
  const root = makeRoot();
  try {
    const lane = BrainLaneService.of().brainSessionOf(root, "capitalist-brain-triage");
    assert.equal(lane.gen, 1);
    assert.equal(lane.fresh, true);
    const rows = indexRows(root).filter((r) => r.lane === "capitalist-brain-triage");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].gen, 0);
    assert.equal(rows[0].cause, "brain_cap");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("折叠阶段：第一个 tick 补扫，收尾时归档当前代", () => {
  const root = makeRoot();
  try {
    /* 制造两个缺失代：gen 0 与 gen 1。 */
    writeFileSync(
      join(root, ".capitalist", "sessions", "capitalist-19.json"),
      JSON.stringify({base: "capitalist-19", current: "uuid-2", gen: 2, at: T}),
      "utf8",
    );
    const rt = {root, historyBackfilled: false, historyClosed: false, stopping: false};
    assert.deepEqual(historyPhase.run({rt}), {kind: "next"});
    assert.equal(rt.historyBackfilled, true);
    assert.deepEqual(
      FoldQueryModel.of().listFolds(root, {lane: "capitalist-19"}).map((r) => r.gen).sort(),
      [0, 1],
    );

    /* 再跑一轮不重复补扫。 */
    historyPhase.run({rt});
    assert.equal(indexRows(root).length, 2);

    /* 收尾：调度层当前代 gen 1 尚未折叠，应写 next_gen=-1。 */
    BrainLaneService.of().brainSessionOf(root, "capitalist-brain-triage");
    rt.stopping = true;
    historyPhase.run({rt});
    assert.equal(rt.historyClosed, true);
    const brain = FoldModel.of().readFold(root, "capitalist-brain-triage", 1);
    assert.ok(brain, "归档应折叠当前代");
    assert.equal(brain.next_gen, -1);
    assert.equal(brain.cause, "root_closed");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("手动重建动作：单代 rev+1，参数错误返回拒绝", () => {
  const root = makeRoot();
  try {
    SessionLaneService.of().rotateAllLanes(root, "ctx_full");
    const before = FoldModel.of().readFold(root, "capitalist-19", 0);
    assert.equal(before.rev, 1);

    const ok = RebuildAction.entry.run({root, arg: "capitalist-19 0"});
    assert.equal(ok.ok, true, ok.reason);
    const after = FoldModel.of().readFold(root, "capitalist-19", 0);
    assert.equal(after.rev, 2);
    assert.equal(after.items.length > 0, true);

    assert.equal(RebuildAction.entry.run({root, arg: ""}).ok, false);
    assert.equal(RebuildAction.entry.run({root, arg: "capitalist-19"}).ok, false);
    assert.equal(RebuildAction.entry.run({root, arg: "capitalist-19 x"}).ok, false);

    const all = RebuildAction.entry.run({root, arg: "all"});
    assert.equal(all.ok, true, all.reason);
    assert.match(all.detail, /全量重建完成/);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
