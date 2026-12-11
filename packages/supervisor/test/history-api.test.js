/**
 * 第四批：CLI 与看板接口的列表 / 详情 / 检索，归档联动与淘汰。
 *
 * 不启 HTTP 端口：handler 直接接收模拟上下文；CLI 直接调命令函数并截获 stdout。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {FoldQueryModel} = require("../dist/model/record/FoldQueryModel.js");
const {FoldService} = require("../dist/service/context/FoldService.js");
const {FoldRetention} = require("../dist/service/context/FoldRetention.js");
const {HistoryApi} = require("../dist/api/board/routes/HistoryApi.js");
const {HistoryCommand} = require("../dist/api/cli/cmd/HistoryCommand.js");
const {ArchiveService} = require("../dist/service/context/ArchiveService.js");
const LANE = "capitalist-19";
const T = "2026-11-26T13:00:00.000Z";

function jsonl(file, rows) {
  mkdirSync(join(file, ".."), {recursive: true});
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), "cap-history-api-"));
  const cap = join(root, ".capitalist");
  jsonl(join(cap, "inbox", "dispatch.jsonl"), [
    {id: "19-1", at: T, action: "落地折叠", status: "done", done_at: T, note: "ALPHA 结论已落盘"},
  ]);
  jsonl(join(cap, "ledger", "events.jsonl"), [
    {at: T, event: "mq_triage", kind: "mq_triage", dispatch: "19-1", decision: "ALPHA 继续"},
  ]);
  mkdirSync(join(cap, "sessions"), {recursive: true});
  writeFileSync(
    join(cap, "sessions", `${LANE}.json`),
    JSON.stringify({base: LANE, current: "uuid-0", gen: 1, at: T}),
    "utf8",
  );
  const r = new FoldService(root).foldLane(LANE, 0, "ctx_full");
  assert.equal(r.ok, true, r.error);
  return root;
}

function fakeCtx(url, root) {
  const out = {status: 0, body: "", headers: {}};
  const res = {
    writeHead(code, headers) {
      out.status = code;
      out.headers = headers || {};
    },
    end(body) {
      out.body = String(body ?? "");
    },
  };
  return {ctx: {url, opts: {root}, res}, out};
}

function bodyOf(out) {
  return JSON.parse(out.body);
}

/* ---------- 看板接口 ---------- */

test("GET /api/history：列表返回 envelope 与索引行", () => {
  const root = makeRoot();
  try {
    const {ctx, out} = fakeCtx(`/api/history?limit=20&root=${encodeURIComponent(root)}`, root);
    HistoryApi.of().handleHistory(ctx);
    const body = bodyOf(out);
    assert.equal(body.ok, true);
    assert.equal(body.rows.length, 1);
    assert.equal(body.rows[0].fold_id, `${LANE}:0`);
    assert.equal(body.total, 1);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("GET /api/history/search：命中段名随行返回", () => {
  const root = makeRoot();
  try {
    const {ctx, out} = fakeCtx(
      `/api/history/search?q=${encodeURIComponent("ALPHA 继续")}&lane=${LANE}&root=${encodeURIComponent(root)}`,
      root,
    );
    HistoryApi.of().handleHistory(ctx);
    const body = bodyOf(out);
    assert.equal(body.ok, true);
    assert.equal(body.rows.length, 1);
    assert.equal(body.rows[0].hit, "decision");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("GET /api/history/<lane>/<gen>：详情返回六段 items 与 metrics", () => {
  const root = makeRoot();
  try {
    const {ctx, out} = fakeCtx(`/api/history/${LANE}/0?root=${encodeURIComponent(root)}`, root);
    HistoryApi.of().handleHistoryDetail(ctx);
    const body = bodyOf(out);
    assert.equal(body.ok, true);
    assert.equal(body.lane, LANE);
    assert.equal(body.gen, 0);
    assert.ok(Array.isArray(body.items) && body.items.length > 0);
    assert.equal(typeof body.metrics.chars, "number");

    const missing = fakeCtx(`/api/history/${LANE}/9?root=${encodeURIComponent(root)}`, root);
    assert.throws(() => HistoryApi.of().handleHistoryDetail(missing.ctx), /未找到/);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

/* ---------- CLI ---------- */

function runCli(args) {
  const chunks = [];
  const orig = process.stdout.write.bind(process.stdout);
  /* 测试进程本身可能带 CAPITALIST_WORKER_ID：重建用例按“人工执行”跑，先移除该变量。 */
  const workerId = process.env.CAPITALIST_WORKER_ID;
  if (args.asHuman) delete process.env.CAPITALIST_WORKER_ID;
  process.stdout.write = (s) => {
    chunks.push(String(s));
    return true;
  };
  try {
    const code = HistoryCommand.of().cmdHistory({
      cmd: "history",
      positional: args.positional || [],
      flags: args.flags || {}
    });
    return {code, text: chunks.join("")};
  } finally {
    process.stdout.write = orig;
    if (args.asHuman && workerId !== undefined) process.env.CAPITALIST_WORKER_ID = workerId;
  }
}

test("capitalist history：列表 / 详情 / 检索三个入口", () => {
  const root = makeRoot();
  try {
    const list = runCli({flags: {root}});
    assert.equal(list.code, 0);
    assert.match(list.text, new RegExp(`${LANE}`));
    assert.match(list.text, /gen=0/);

    const detail = runCli({positional: [LANE], flags: {root, gen: "0"}});
    assert.equal(detail.code, 0);
    assert.match(detail.text, /## 决策结论/);
    assert.match(detail.text, /原文：\.capitalist\/ledger\/events\.jsonl/);

    const search = runCli({positional: ["search", "ALPHA 继续"], flags: {root}});
    assert.equal(search.code, 0);
    assert.match(search.text, /\[decision\]/);

    const empty = runCli({positional: ["search", "没有这个词"], flags: {root}});
    assert.equal(empty.code, 0);
    assert.match(empty.text, /没有历史摘要|没有命中/);

    const json = runCli({flags: {root, json: true}});
    assert.equal(JSON.parse(json.text).ok, true);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("capitalist history --rebuild：成功 0，参数错误 1", () => {
  const root = makeRoot();
  try {
    const ok = runCli({positional: [LANE, "0"], flags: {root, rebuild: true}, asHuman: true});
    assert.equal(ok.code, 0);
    assert.match(ok.text, /已重建/);

    const bad = runCli({flags: {root, rebuild: true}, asHuman: true});
    assert.equal(bad.code, 1);

    const all = runCli({flags: {root, "rebuild-all": true}, asHuman: true});
    assert.equal(all.code, 0);

    /* 工作进程只读：带 CAPITALIST_WORKER_ID 时 --rebuild 被拒。 */
    const saved = process.env.CAPITALIST_WORKER_ID;
    process.env.CAPITALIST_WORKER_ID = "19-P1";
    try {
      const denied = runCli({positional: [LANE, "0"], flags: {root, rebuild: true}});
      assert.equal(denied.code, 1);
      assert.match(denied.text, /工作进程只读/);
    } finally {
      if (saved === undefined) delete process.env.CAPITALIST_WORKER_ID;
      else process.env.CAPITALIST_WORKER_ID = saved;
    }
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("归档联动：搬走派单前折叠，整条 lane 搬空后摘要进归档并留墓碑", () => {
  const root = makeRoot();
  try {
    const r = ArchiveService.of().archiveScope(root, {dispatchIds: ["19-1"]});
    assert.equal(r.dispatches, 1);
    const archived = join(r.dir, "history", LANE, "gen-0.json");
    assert.ok(readFileSync(archived, "utf8").includes(`${LANE}`), "摘要应随归档搬入 history/");
    assert.ok(!FoldQueryModel.of().listFolds(root, {lane: LANE}).some((x) => !x.evicted), "L1 应已淘汰");

    const index = readFileSync(join(root, ".capitalist", "history", "index.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const tomb = index.filter((x) => x.fold_id === `${LANE}:0`).pop();
    assert.equal(tomb.evicted, true);
    assert.match(String(tomb.moved_to), /archive\/cleared-.*\/history\/capitalist-19/);

    /* 含归档开关：从归档索引中读回该 lane 的墓碑行。 */
    const full = runCli({flags: {root, "include-archived": true}});
    assert.match(full.text, /capitalist-19/);
    assert.match(full.text, /已淘汰/);

    /* 墓碑命中：检索按 lane 命中墓碑时返回墓碑行，不返回空。 */
    const tombHit = runCli({positional: ["search", LANE], flags: {root, "include-archived": true}});
    assert.equal(tombHit.code, 0);
    assert.match(tombHit.text, /capitalist-19/);
    assert.match(tombHit.text, /已淘汰/);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("会话退役：标记成功后折叠当前代，cause=retired", () => {
  const root = makeRoot();
  try {
    mkdirSync(join(root, ".capitalist", "ledger"), {recursive: true});
    writeFileSync(
      join(root, ".capitalist", "ledger", "sessions.json"),
      JSON.stringify({
        "uuid-0": {role: "worker", first_seen: T, last_seen: T, retired: false},
        "uuid-1": {role: "worker", first_seen: T, last_seen: T, retired: false},
      }),
      "utf8",
    );
    /* 当前代改为 1，退役折叠 gen 1。 */
    writeFileSync(
      join(root, ".capitalist", "sessions", `${LANE}.json`),
      JSON.stringify({base: LANE, current: "uuid-1", gen: 1, at: T}),
      "utf8",
    );
    assert.equal(new FoldService(root).retireSessionAndFold("uuid-1", "交接"), true);
    const rows = FoldQueryModel.of().listFolds(root, {lane: LANE});
    const row = rows.find((x) => x.gen === 1);
    assert.ok(row, "退役应折叠当前代");
    assert.equal(row.cause, "retired");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("淘汰：同 lane 超过 8 代时最老一代只留墓碑", () => {
  const root = makeRoot();
  try {
    for (let g = 1; g <= 9; g += 1) {
      assert.equal(new FoldService(root).foldLane(LANE, g, "ctx_full").ok, true);
    }
    FoldRetention.of().enforceRetention(root, LANE);
    const rows = FoldQueryModel.of().listFolds(root, {lane: LANE, limit: 200});
    const alive = rows.filter((x) => !x.evicted);
    assert.ok(alive.length <= 8, `保留 ${alive.length} 代，超过 8`);
    assert.ok(rows.some((x) => x.evicted), "应有墓碑");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
