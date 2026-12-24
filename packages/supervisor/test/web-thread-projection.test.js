/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 前端线程侧只读投影五组函数的合并验收：合并后每组的实现只剩一处，
 * 调用点取得的返回值与原各份实现一致；分档与分组键直接与后端逐档核对，不各写一份字面量。
 *
 * 运行：node --test test/web-thread-projection.test.js（依赖 dist 里的 taskBucket / TASK_BUCKETS）。
 */

const test = require("node:test");
const assert = require("node:assert");
const {join} = require("node:path");
const {pathToFileURL} = require("node:url");
const {readFileSync, readdirSync} = require("node:fs");

const WEB = join(__dirname, "..", "web", "src");
const THREAD = pathToFileURL(join(WEB, "lib", "thread.js")).href;
const USAGE = pathToFileURL(join(WEB, "lib", "usage.js")).href;
const QUEUE_ORDER = pathToFileURL(join(WEB, "lib", "queueOrder.js")).href;

const {TASK_BUCKETS} = require("../dist/service/board/thread/ThreadsService.js");
const {ThreadBucketService} = require("../dist/service/board/thread/ThreadBucketService.js");

/** 合并后的五个出口：thread.js 四个 + usage.js 的 spendOf。 */
async function libs() {
  const thread = await import(THREAD);
  const usage = await import(USAGE);
  return {...thread, spendOf: usage.spendOf};
}

/* ---------- D20 dispatchOf ---------- */

test("dispatchOf：dispatch id 优先于同分片", async () => {
  const {dispatchOf} = await libs();
  const byId = {id: "d-1", shard: "s-1", action: "id"};
  const byShard = {id: "d-2", shard: "s-1", action: "shard"};
  assert.strictEqual(dispatchOf({dispatch: "d-1", shard: "s-1"}, [byShard, byId]), byId);
});

test("dispatchOf：id 未命中时回落到同分片", async () => {
  const {dispatchOf} = await libs();
  const byShard = {id: "d-2", shard: "s-1", action: "shard"};
  assert.strictEqual(dispatchOf({dispatch: "d-9", shard: "s-1"}, [byShard]), byShard);
});

test("dispatchOf：无匹配、空会话与非数组快照都返回 null 且不抛", async () => {
  const {dispatchOf} = await libs();
  const ds = [{id: "d-1", shard: "s-1"}];
  assert.strictEqual(dispatchOf(null, ds), null);
  assert.strictEqual(dispatchOf({}, ds), null);
  assert.strictEqual(dispatchOf({dispatch: "x", shard: "y"}, ds), null);
  /* chat-pane 原实现在 props.dispatches 非数组时会抛；合并版按空快照兜底。 */
  assert.strictEqual(dispatchOf({dispatch: "x"}, undefined), null);
  assert.strictEqual(dispatchOf({shard: "y"}, "not-array"), null);
});

/* ---------- D22 bucketOf ---------- */

test("bucketOf：只读服务端 bucket，缺失与空入参按异常桶", async () => {
  const {bucketOf} = await libs();
  assert.strictEqual(bucketOf({bucket: "paused"}), "paused");
  assert.strictEqual(bucketOf({bucket: "closed"}), "closed");
  assert.strictEqual(bucketOf({bucket: "queue"}), "queue");
  /* 只有 status 没有 bucket 时不再按 status 推导，落异常档让问题可见。 */
  assert.strictEqual(bucketOf({status: "running"}), "bad");
  assert.strictEqual(bucketOf({}), "bad");
  assert.strictEqual(bucketOf(null), "bad");
});

test("bucketOf：6 个桶与服务端两个分桶入口逐桶核对", async () => {
  const {bucketOf} = await libs();
  /* 未结束看进程与派单状态，已结束看结束码：两者合起来覆盖全部状态。 */
  const statusSamples = ["running", "starting", "claimed", "queued", "open", "suspended", "paused", "done", "finished", "canceled", "weird"];
  const endSamples = ["done", "canceled", "failed", "judging", "retry"];
  const seen = new Set();
  for (const status of statusSamples) {
    const expect = ThreadBucketService.of().bucketOfStatus(status);
    seen.add(expect);
    assert.strictEqual(bucketOf({bucket: expect}), expect, `status=${status}`);
  }
  for (const end of endSamples) {
    const expect = ThreadBucketService.of().bucketOfEnd(end);
    seen.add(expect);
    assert.strictEqual(bucketOf({bucket: expect}), expect, `end=${end}`);
  }
  assert.deepStrictEqual([...seen].sort(), [...TASK_BUCKETS].sort(), "样本应覆盖服务端全部取值");
  /* 进程已退出不再是“已完成”：结局只看结束码。 */
  assert.strictEqual(ThreadBucketService.of().bucketOfStatus("exited"), "bad");
  assert.strictEqual(ThreadBucketService.of().bucketOfEnd("failed"), "bad");
  assert.strictEqual(ThreadBucketService.of().bucketOfEnd("retry"), "queue");
});

/* ---------- D21 startedAt ---------- */

test("startedAt：合法 ISO 取毫秒，空、非法与缺字段为 0", async () => {
  const {startedAt} = await libs();
  const iso = "2026-01-02T03:04:05.000Z";
  assert.strictEqual(startedAt({started_at: iso}), Date.parse(iso));
  assert.strictEqual(startedAt({started_at: "x"}), 0);
  assert.strictEqual(startedAt({started_at: ""}), 0);
  assert.strictEqual(startedAt({}), 0);
  assert.strictEqual(startedAt(null), 0);
});

test("queueOrder：先按分桶，同桶任务号从小到大，号相同按 id 收敛", async () => {
  const {queueOrder} = await import(QUEUE_ORDER);
  const rows = [
    {id: "d1", bucket: "done", no: "09"},
    {id: "q1", bucket: "queue", no: "03"},
    {id: "r1", bucket: "run", no: "02"},
    {id: "r2", bucket: "run", no: "12"},
    {id: "b1", bucket: "bad", no: "07"},
    {id: "p1", bucket: "paused", no: "05"},
    {id: "c1", bucket: "canceled", no: "08"},
  ];
  assert.deepStrictEqual(
    queueOrder(rows).map((t) => t.id),
    ["r1", "r2", "q1", "b1", "p1", "c1", "d1"],
  );
});

test("queueOrder：待裁决与排队同档，不落到已取消之后", async () => {
  const {queueOrder} = await import(QUEUE_ORDER);
  const rows = [
    {id: "c1", bucket: "canceled", no: "01"},
    {id: "v1", bucket: "review", no: "02"},
    {id: "q1", bucket: "queue", no: "03"},
    {id: "d1", bucket: "done", no: "04"},
  ];
  /* 同档按任务号：待裁决与排队各自按号排，两者都排在已取消之前。 */
  assert.deepStrictEqual(queueOrder(rows).map((t) => t.id), ["v1", "q1", "c1", "d1"]);
});

test("queueOrder：同档同号或没有号时按 id 正序收敛，且不改入参", async () => {
  const {queueOrder} = await import(QUEUE_ORDER);
  const rows = [
    {id: "b", bucket: "queue"},
    {id: "c", bucket: "queue"},
    {id: "a", bucket: "queue"},
  ];
  assert.deepStrictEqual(queueOrder(rows).map((t) => t.id), ["a", "b", "c"]);
  assert.deepStrictEqual(rows.map((t) => t.id), ["b", "c", "a"], "排序不改入参");
  /* 无号的任务不插到有号任务前面，同档内落在末尾。 */
  assert.deepStrictEqual(
    queueOrder([{id: "z", bucket: "queue"}, {id: "y", bucket: "queue", no: "01"}]).map((t) => t.id),
    ["y", "z"],
  );
  /* 未登记的档排在已完成之前，不排到已完成之后。 */
  assert.deepStrictEqual(
    queueOrder([{id: "x", bucket: "done"}, {id: "y", bucket: "new"}]).map((t) => t.id),
    ["y", "x"],
  );
});

/* ---------- D24 numOr ---------- */

test("numOr：未给兜底时默认为 null，显式兜底为 0 时取 0，0 与数字串不被当缺失", async () => {
  const {numOr} = await libs();
  /*
   * 三份原实现都用 Number.isFinite(Number(v))：undefined、"abc" 落默认值；
   * null 与 "" 经 Number() 归零，是有效数值 0（三份原实现同样如此），合并时不改判据。
   */
  assert.strictEqual(numOr(undefined), null);
  assert.strictEqual(numOr("abc"), null);
  assert.strictEqual(numOr(null), 0);
  assert.strictEqual(numOr(""), 0);
  assert.strictEqual(numOr("abc", 0), 0);
  assert.strictEqual(numOr(null, 0), 0);
  /* 0 与数字串是有效数值，不能落默认值。 */
  assert.strictEqual(numOr(0), 0);
  assert.strictEqual(numOr("3"), 3);
  assert.strictEqual(numOr(0, "—"), 0);
  /* 计量两处原实现用 0 作默认值（counts 缺键视为零），顶栏用 null 作默认值（显示“—”）。 */
  assert.strictEqual(numOr(undefined, 0), 0);
  assert.strictEqual(numOr(undefined), null);
});

/* ---------- D23 spendOf ---------- */

test("spendOf：积分优先于 reported 与现金，四字段齐备", async () => {
  const {spendOf} = await libs();
  const r = spendOf({credit: 12, reported: false, billing_unit: "usd", cost_usd: 9, total_tokens: 100});
  assert.match(r.text, /12/);
  assert.strictEqual(r.num, "12");
  assert.ok(r.unit);
  assert.ok(r.tip);
  assert.deepStrictEqual(Object.keys(r).sort(), ["num", "text", "tip", "unit"]);
  /* 数字串与 0 积分也按积分档取值（原 usage.js 规则）。 */
  assert.strictEqual(spendOf({credit: "7"}).num, "7");
});

test("spendOf：未上报为空文本，报告路径给出原因", async () => {
  const {spendOf} = await libs();
  const r = spendOf({unavailable_reason: "日志已清理"});
  assert.deepStrictEqual(Object.keys(r).sort(), ["num", "text", "tip", "unit"]);
  assert.strictEqual(r.text, "");
  assert.strictEqual(r.num, "");
  assert.strictEqual(r.unit, "");
  assert.strictEqual(r.tip, "日志已清理");
});

test("spendOf：现金先于 token，无现金时回落 token", async () => {
  const {spendOf} = await libs();
  const cash = spendOf({reported: true, billing_unit: "usd", cost_usd: 1.5, total_tokens: 100});
  assert.strictEqual(cash.text, "$1.50");
  assert.strictEqual(cash.unit, "$");
  const tokens = spendOf({reported: true, total_tokens: 1200});
  assert.match(tokens.text, /1\.2k/);
  assert.strictEqual(tokens.unit, "token");
  /* 0 现金不命中现金档，继续回落 token。 */
  assert.match(spendOf({reported: true, billing_unit: "usd", cost_usd: 0, total_tokens: 1200}).text, /token/);
});

test("spendOf：积分计费无数值时不回落 token，creditHost 只补旧载荷", async () => {
  const {spendOf} = await libs();
  const metered = spendOf({reported: true, total_tokens: 100, credit_metered: true});
  assert.strictEqual(metered.text, "");
  assert.ok(metered.tip);
  const host = spendOf({reported: true, total_tokens: 100}, {creditHost: true});
  assert.strictEqual(host.text, "");
  assert.ok(host.tip);
  /* 非积分制宿主仍按 token 显示，说明 creditHost 只在传入时生效。 */
  assert.match(spendOf({reported: true, total_tokens: 100}).text, /token/);
});

test("spendOf：有用量无明细时兜底为空文本", async () => {
  const {spendOf} = await libs();
  const r = spendOf({reported: true});
  assert.strictEqual(r.text, "");
  assert.strictEqual(r.num, "");
  assert.strictEqual(r.unit, "");
  assert.ok(r.tip);
});

/* ---------- 验收：五组在 web/src 各只出现一处 ---------- */

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir, {withFileTypes: true})) {
    const p = join(dir, name.name);
    if (name.isDirectory()) out.push(...walk(p));
    else if (/\.(vue|js)$/.test(name.name)) out.push(p);
  }
  return out;
}

function hits(pattern) {
  const re = new RegExp(pattern, "g");
  const found = [];
  for (const file of walk(WEB)) {
    const src = readFileSync(file, "utf8");
    const n = (src.match(re) || []).length;
    // 断言中的相对路径统一归一化为正斜杠：Windows 下 walk 得到的是反斜杠原生路径。
    const rel = file.slice(WEB.length + 1).split(/[\\/]/).join("/");
    if (n) found.push([rel, n]);
  }
  return found;
}

test("验收：五组函数在 web/src 中各只出现一处，组件与 App 无本地副本", () => {
  assert.deepStrictEqual(hits("function dispatchOf"), [["lib/thread.js", 1]]);
  assert.deepStrictEqual(hits("function bucketOf"), [["lib/thread.js", 1]]);
  assert.deepStrictEqual(hits("function spendOf"), [["lib/usage.js", 1]]);
  /* 后两组的本地箭头函数已删除，合并后的名字是 startedAt / numOr。 */
  assert.deepStrictEqual(hits("const startedMs = "), []);
  assert.deepStrictEqual(hits("const num = \\(v\\) =>"), []);
  assert.deepStrictEqual(hits("function startedAt"), [["lib/thread.js", 1]]);
  assert.deepStrictEqual(hits("function numOr"), [["lib/thread.js", 1]]);
});
