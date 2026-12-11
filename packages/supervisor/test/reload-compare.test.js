/**
 * 重载需求比对的单测：六档状态、复验单优先、重派计数口径、恢复顺序与简报裁剪。
 *
 * 状态判定是重载“不重做已完成工作”的唯一依据，因此逐档钉住优先级；
 * 简报裁剪钉住“需求原文最多 30%、增量段落先保”，避免重载后监工只知道要求、不知道进度。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync, mkdtempSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {ReloadCompareService} = require("../dist/service/context/ReloadCompareService.js");
const {ReloadPathsModel} = require("../dist/model/context/ReloadPathsModel.js");
const T0 = Date.parse("2026-01-01T00:00:00.000Z");

/** 一张派单行；`at` 由分钟偏移生成，便于校验台账行序。 */
function row(id, status, opts = {}) {
  return {
    id,
    status,
    at: new Date(T0 + (opts.min ?? 0) * 60_000).toISOString(),
    lineage: opts.lineage ?? id,
    shard: opts.shard ?? "",
    action: opts.action ?? `改 ${id}.ts`,
    attempt: opts.attempt ?? 1,
    ...(opts.source ? {source: opts.source} : {}),
  };
}

/** 四项证据齐全的 confirmed 记录。 */
function confirmed(claim, id = "L1") {
  return {
    id,
    claim,
    verdict: "confirmed",
    evidence: {baseline: "b", probe: "p", diff: "d", repro: "r"},
    at: "2026-01-01T00:30:00.000Z",
  };
}

test("T3 六种状态：进行中 > 失败 > 报完成待确认 > done（有证据）> done（无证据）> 未开始", () => {
  const cases = [
    ["在途", [row("D-1", "open")], [], "in_progress"],
    ["失败", [row("D-2", "failed")], [], "failed"],
    ["报完成无证据", [row("D-3", "done")], [], "done_unverified"],
    ["review", [row("D-4", "review")], [], "done_unverified"],
    ["复验在途", [row("D-5", "done"), row("V-5", "open", {source: "reverify", lineage: "D-5"})], [], "done_unverified"],
    ["复验已结束", [row("D-6", "review"), row("V-6", "done", {
      source: "reverify",
      lineage: "D-6"
    })], [], "done_verified"],
    ["有证据的 done", [row("D-7", "done", {min: 7, shard: "shard-7"})], [confirmed("shard-7 已核对")], "done_verified"],
  ];

  for (const [name, chain, ledger, want] of cases) {
    const item = ReloadCompareService.of().classifyItem(null, chain[0].lineage ?? chain[0].id, chain, ledger);
    assert.equal(item.state, want, `${name} -> ${want}`);
  }
});

test("T4 复验派单优先于 review：复验 done 即 verified_by 复验派单，重载不再重复派", () => {
  const chain = [row("D-9", "review"), row("V-9", "done", {source: "reverify", lineage: "D-9", min: 9})];
  const item = ReloadCompareService.of().classifyItem(null, "D-9", chain, []);

  assert.equal(item.state, "done_verified", "复验派单已结束，即视为已验证，不因业务派单仍为 review 而改变");
  assert.equal(item.verified_by, "V-9", "依据指向复验派单，而不是业务派单");
  assert.equal(item.dispatches.length, 2, "两条派单都留在摘要里");
});

test("T5 重派计数：retries 取最大 attempt-1，failures 只算起算点之后且 done 清零", () => {
  const chain = [
    row("D-1", "failed", {min: 0, attempt: 1}),
    row("D-1", "failed", {min: 1, attempt: 2}),
    row("D-1", "done", {min: 2, attempt: 3}),
  ];
  const plain = ReloadCompareService.of().classifyItem(null, "D-1", chain, []);
  assert.equal(plain.retries, 2, "派过三次，重派两次");
  assert.equal(plain.failures, 0, "最后一条 done 将连续失败清零");

  const allFailed = [row("D-2", "failed", {min: 0, attempt: 1}), row("D-2", "failed", {
    min: 1,
    attempt: 2
  }), row("D-2", "failed", {min: 2, attempt: 3})];
  const resetAt = new Date(T0 + 30_000).toISOString();
  const afterReset = ReloadCompareService.of().classifyItem({retry_resets: {"*": resetAt}}, "D-2", allFailed, []);
  assert.equal(afterReset.failures, 2, "起算点之前的失败不计");
  assert.equal(afterReset.retries, 2, "重派计数按累计规则统计，不受 retry_resets 影响");

  const single = ReloadCompareService.of().classifyItem(null, "D-3", [row("D-3", "open")], []);
  assert.equal(single.retries, 0, "只派过一次，没有重派");
});

test("T6 恢复顺序：reverify / pending 都按 resume_order 重排，未列出的排在最后", () => {
  const snap = {
    version: 1,
    gen: 3,
    at: "2026-01-01T00:00:00.000Z",
    at_ts: 0,
    target: "",
    policy: "",
    next_action: "",
    requirements: [],
    items: [
      {key: "k1", title: "一", state: "done_unverified", why: "", action: "", retries: 0, failures: 0, dispatches: []},
      {key: "k2", title: "二", state: "done_unverified", why: "", action: "", retries: 0, failures: 0, dispatches: []},
      {key: "k3", title: "三", state: "done_unverified", why: "", action: "", retries: 0, failures: 0, dispatches: []},
      {key: "k4", title: "四", state: "not_started", why: "", action: "", retries: 0, failures: 0, dispatches: []},
      {key: "k5", title: "五", state: "in_progress", why: "", action: "", retries: 0, failures: 0, dispatches: []},
    ],
    directives: [],
    asks: [],
    decisions: [],
    boundaries: [],
    retries: {},
    dispatch_order: [],
    resume_order: ["k4", "k3", "k2", "k1"],
    metrics: {
      before_chars: 0,
      after_chars: 0,
      events_total: 0,
      events_dropped: 0,
      events_kept: 0,
      items: 5,
      done_verified: 0,
      done_unverified: 3,
      unfinished: 2,
      directives: 0,
      asks: 0
    },
  };
  const plan = ReloadCompareService.of().buildResumePlan(snap);

  assert.deepEqual(plan.reverify.map((i) => i.key), ["k3", "k2", "k1"], "待复验按 resume_order 重排");
  assert.deepEqual(plan.pending.map((i) => i.key), ["k4", "k5"], "未开始的按 resume_order；未列出的排最后");
  assert.equal(plan.gen, 3, "计划带上快照的代次");
});

test("T7 简报裁剪：增量段落先保，需求原文不超过 30% 配额并被标明截断", () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-brief-"));
  mkdirSync(join(root, ".capitalist", "reload"), {recursive: true});
  const need = "需求原文".repeat(3000);
  const md = [
    "# 监工重载简报（gen 2）",
    "生成于 2026-01-01T00:00:00.000Z｜目标：演示｜守卫：demo",
    "下一步：继续",
    "",
    "## 需求原文（逐字保留，非待办清单）",
    "【policy.context】",
    need,
    "",
    "## 未完成（重载后继续，不重复已完成的工作）",
    "- [failed] 改 src/a.ts：最后一单 D-1 失败：超时",
    "",
    "## 待复验（已做但未验证，重载后必须派复验，不得视为完成）",
    "- 改 src/b.ts：已结束但证据台账中没有对应的已确认记录",
    "",
    "## 已完成（不重派；只留标题与依据）",
    "- 改 src/c.ts（证据齐全）",
    "",
    "## 用户未处理的插话（原话，依原话执行）",
    "- 把按钮放到框内",
    "",
    "## 未裁决提问（待用户回填，不自行裁决）",
    "- 问Q1 右栏这两条归谁？",
    "",
    "## 决策结论",
    "- (answer) 先做 a",
    "",
    "## 重派计数",
    "- k1: 重派 2 次",
  ].join("\n");
  writeFileSync(ReloadPathsModel.of().contextPath(root), md, "utf8");

  const maxChars = 3000;
  const out = ReloadCompareService.of().reloadBrief(root, maxChars);

  assert.ok(out.length <= maxChars, "不超过调用方给的上限");
  assert.ok(out.includes("## 未完成") && out.includes("最后一单 D-1 失败"), "未完成段原样保留");
  assert.ok(out.includes("## 待复验"), "待复验段保留");
  assert.ok(out.includes("把按钮放到框内"), "插话段保留");
  assert.ok(out.includes("右栏这两条归谁"), "未裁决提问段保留");
  assert.ok(out.includes("(answer) 先做 a"), "决策结论段保留");

  const needStart = out.indexOf("## 需求原文");
  const needEnd = out.indexOf("## 未完成");
  assert.ok(needStart >= 0 && needEnd > needStart, "需求原文段仍在未完成段之前");
  const needPart = out.slice(needStart, needEnd);
  assert.ok(needPart.length <= Math.floor(maxChars * 0.3) + 200, "需求原文被压到 30% 配额附近");
  assert.ok(needPart.includes("全文在 .capitalist/reload/context.md"), "被截断的段落标明全文位置");
});
