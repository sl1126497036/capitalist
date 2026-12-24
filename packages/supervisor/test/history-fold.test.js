/**
 * 折叠模块（`core/record/history.ts`）的单测。
 *
 * 夹具按六类条目各造一条：需求、结论、卡点、产出物、失败、未完成；
 * 另核对同一 `fold_id` 重复折叠不新增索引行、超限降级顺序与索引/摘要写入位置。
 *
 * 只建临时任务根，不启看板、不启监工。
 */

const test = require("node:test");
const assert = require("node:assert");
const {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {FoldModel} = require("../dist/model/record/FoldModel.js");
const {FoldQueryModel} = require("../dist/model/record/FoldQueryModel.js");
const {LaneUtils} = require("../dist/kernel/util/LaneUtils.js");
const {FoldItems} = require("../dist/service/context/FoldItems.js");
const {FoldService} = require("../dist/service/context/FoldService.js");
const {HistoryBriefService} = require("../dist/service/context/HistoryBriefService.js");
const LANE = "capitalist-19";
const T = "2026-11-26T13:00:00.000Z";
const T2 = "2026-11-26T13:10:00.000Z";
const T3 = "2026-11-26T13:20:00.000Z";

function jsonl(file, rows) {
  mkdirSync(join(file, ".."), {recursive: true});
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

/** 造一个只含该派单夹具的任务根。 */
function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), "cap-history-"));
  const cap = join(root, ".capitalist");

  jsonl(join(cap, "inbox", "dispatch.jsonl"), [
    {
      id: "19-1",
      at: T,
      action: "把折叠模块落地，夹具覆盖六类条目",
      status: "done",
      done_at: T2,
      note: "折叠模块已落盘，索引只增",
      review_note: "核对通过",
      acceptance: "单测通过",
    },
    {
      id: "19-2",
      at: T,
      action: "补写淘汰顺序",
      status: "failed",
      done_at: T3,
      retry_why: "夹具未覆盖墓碑",
    },
    {id: "19-3", at: T3, action: "接入镜像检索", status: "claimed"},
  ]);

  jsonl(join(cap, "mq", "reports.jsonl"), [
    {
      id: "19-W2S-1",
      at: T2,
      from: "19-P1",
      dispatch: "19-1",
      shard: "19",
      kind: "stuck",
      severity: "warn",
      text: "取号锁被占用",
      needs: "decision"
    },
    {
      id: "19-W2S-2",
      at: T3,
      from: "19-P1",
      dispatch: "19-1",
      shard: "19",
      kind: "report",
      severity: "info",
      text: "已写单测",
      evidence: "test/history-fold.test.js",
      needs: "none"
    },
  ]);

  jsonl(join(cap, "ledger", "direct.jsonl"), [
    {at: T2, type: "direct", text: "先做模块再做阶段", shard: "19"},
  ]);

  jsonl(join(cap, "ledger", "events.jsonl"), [
    {at: T2, event: "mq_triage", kind: "mq_triage", dispatch: "19-1", decision: "继续执行", why: "卡点可自行解除"},
    {at: T3, event: "lane_rotated", kind: "lane_rotated", base: LANE, from_gen: 1, to_gen: 2, why: "ctx_full"},
  ]);

  mkdirSync(join(cap, "sessions"), {recursive: true});
  writeFileSync(
    join(cap, "sessions", `${LANE}.json`),
    JSON.stringify({base: LANE, current: `${LANE}-g2`, gen: 2, sig: "", ctx_used: null, ctx_window: null, at: T3}),
    "utf8",
  );
  return root;
}

function indexRows(root) {
  const file = join(root, ".capitalist", "history", "index.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test("折叠一代：六类条目齐全，摘要与索引都落盘", () => {
  const root = makeRoot();
  try {
    const r = new FoldService(root).foldLane(LANE, 1, "ctx_full");
    assert.equal(r.ok, true, r.error);
    assert.equal(r.fold_id, LaneUtils.foldIdOf(LANE, 1));

    const rec = FoldModel.of().readFold(root, LANE, 1);
    assert.ok(rec, "摘要文件应可读");
    assert.equal(rec.v, 1);
    assert.equal(rec.next_gen, 2, "取代记录的代次取当前代");
    const types = new Set(rec.items.map((i) => i.type));
    for (const t of ["decision", "requirement", "blocker", "artifact", "failure", "open"]) {
      assert.ok(types.has(t), `缺少 ${t} 条目：${JSON.stringify([...types])}`);
    }
    for (const item of rec.items) {
      assert.ok(item.text.length > 0 && item.text.length <= 240);
      assert.ok(!item.text.includes("\n"), "条目必须是单行");
      assert.ok(item.refs.length >= 1, "每条都要带溯源指针");
      assert.ok(item.refs.length <= 3);
    }
    assert.ok(existsSync(join(root, ".capitalist", "history", LANE, "gen-1.md")));
    assert.match(readFileSync(join(root, ".capitalist", "history", LANE, "gen-1.md"), "utf8"), /## 决策结论/);

    const rows = indexRows(root);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].fold_id, `${LANE}:1`);
    assert.equal(rows[0].next_gen, 2);
    assert.ok(rows[0].head.length <= 120);
    assert.equal(rows[0].evicted, false);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("同一 fold_id 重复折叠不新增索引行，也不重写摘要", () => {
  const root = makeRoot();
  try {
    assert.equal(new FoldService(root).foldLane(LANE, 1, "ctx_full").ok, true);
    const file = join(root, ".capitalist", "history", LANE, "gen-1.json");
    const before = statSync(file).mtimeMs;
    const again = new FoldService(root).foldLane(LANE, 1, "ctx_full");
    assert.equal(again.ok, true);
    assert.equal(again.skipped, true);
    assert.equal(indexRows(root).length, 1);
    assert.equal(statSync(file).mtimeMs, before, "重复折叠不应重写摘要");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("闭环：退役写的 next_gen=-1 在后续换代时只补字段，不重建正文", () => {
  const root = makeRoot();
  try {
    /* 先把会话记录回退到 gen 0：折叠当前代时没有后继代，写 next_gen=-1。 */
    const session = join(root, ".capitalist", "sessions", `${LANE}.json`);
    writeFileSync(session, JSON.stringify({base: LANE, current: `${LANE}`, gen: 0, at: T3}), "utf8");
    assert.equal(new FoldService(root).foldLane(LANE, 0, "retired").ok, true);
    const first = FoldModel.of().readFold(root, LANE, 0);
    assert.equal(first.next_gen, -1);

    writeFileSync(session, JSON.stringify({base: LANE, current: `${LANE}-g2`, gen: 2, at: T3}), "utf8");
    const back = new FoldService(root).foldLane(LANE, 0, "ctx_full");
    assert.equal(back.ok, true);
    assert.equal(back.skipped, false);
    const patched = FoldModel.of().readFold(root, LANE, 0);
    assert.equal(patched.next_gen, 2, "只补 next_gen");
    assert.equal(patched.rev, 2);
    assert.deepEqual(patched.items, first.items, "正文不重建");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("超限降级：条目数压到 40，正文压到 120 字以内", () => {
  const many = Array.from({length: 60}, (_, i) => ({
    type: i % 2 === 0 ? "decision" : "artifact",
    text: "x".repeat(400),
    at: T,
    refs: [{at: T}],
  }));
  const r = FoldItems.of().applyFoldLimits(many, 2000);
  assert.equal(r.truncated, true);
  assert.ok(r.items.length <= 40);
  assert.ok(r.dropped > 0);
  assert.ok(r.items.every((i) => i.text.length <= 120));
});

test("超限降级顺序：先压字，再丢产出物与失败明细，保留决策", () => {
  const items = [
    {type: "decision", text: "d".repeat(240), at: T, refs: [{at: T}]},
    {type: "artifact", text: "a".repeat(240), at: T, refs: [{at: T}]},
    {type: "failure", text: "f".repeat(240), at: T, refs: [{at: T}]},
    {type: "open", text: "o".repeat(240), at: T, refs: [{at: T}]},
  ];
  const r = FoldItems.of().applyFoldLimits(items, 400);
  assert.equal(r.truncated, true);
  assert.ok(r.items.some((i) => i.type === "decision"));
  assert.ok(r.items.some((i) => i.type === "open"));
  assert.ok(r.items.some((i) => i.type === "artifact" && /产出物 \d+ 项/.test(i.text)));
});

test("列表、检索与注入：按 lane 过滤，关键词命中段名，注入不超预算", () => {
  const root = makeRoot();
  try {
    new FoldService(root).foldLane(LANE, 1, "ctx_full");
    const rows = FoldQueryModel.of().listFolds(root, {lane: LANE});
    assert.equal(rows.length, 1);
    assert.equal(rows[0].gen, 1);

    const hit = FoldQueryModel.of().searchFolds(root, "取号锁", {lane: LANE});
    assert.equal(hit.length, 1);
    assert.equal(hit[0].hit, "blocker");

    const deep = FoldQueryModel.of().searchFolds(root, "夹具未覆盖墓碑", {lane: LANE});
    assert.equal(deep.length, 1);
    assert.equal(deep[0].hit, "failure");

    const brief = HistoryBriefService.of().historyBrief(root, LANE, 400, 3);
    assert.ok(brief.length > 0);
    assert.ok(brief.length <= 400, `注入 ${brief.length} 字超过预算`);
    assert.match(brief, /第 1 代/);

    assert.equal(HistoryBriefService.of().historyBrief(root, LANE, 0, 3), "", "预算为 0 时不注入");
    assert.equal(HistoryBriefService.of().historyBrief(root, "capitalist-404", 400, 3), "");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("补扫：缺失的旧代按 gen 补折叠，已存在的跳过", () => {
  const root = makeRoot();
  try {
    const first = new FoldService(root).backfillHistory(50);
    assert.equal(first.folded, 2, "gen 0 与 gen 1 都应补上");
    assert.equal(first.failed, 0);
    const again = new FoldService(root).backfillHistory(50);
    assert.equal(again.folded, 0, "已折叠的代不再补");
    assert.equal(again.failed, 0);
    assert.deepEqual(
      FoldQueryModel.of().listFolds(root, {lane: LANE}).map((r) => r.gen).sort(),
      [0, 1],
    );
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
