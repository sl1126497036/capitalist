/**
 * 监工上下文重载的回归测试。
 *
 * 固定以下四项，任一不成立都会使“重载”等同于状态丢失：
 *
 * 1. 快照里该有的都在：需求原文、每条派生链的状态、未消费插话、未裁决提问、重派计数；
 * 2. 压缩确实生效：心跳与调度节拍不进入简报，需求原文原样保留；
 * 3. done_verified 不重派，done_unverified 必须派复验，且重复调用不重复派；
 * 4. 重载标记会自动清除（进程崩溃不能把看板永久停在“重载中”）。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {PolicyModel} = require("../dist/model/policy/PolicyModel.js");
const {SupervisorContextService} = require("../dist/service/context/SupervisorContextService.js");
const {ReloadCompareService} = require("../dist/service/context/ReloadCompareService.js");
const {ReloadContractService} = require("../dist/service/context/ReloadContractService.js");
const {ReloadPathsModel} = require("../dist/model/context/ReloadPathsModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const POLICY_CONTEXT = "工作根 D:/demo。禁止 git 写操作。只改 src/ 下的文件。";

/** 创建一个带真实台账形状的沙箱任务根。 */
function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-reload-"));
  const capitalist = join(root, ".capitalist");
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(capitalist, _d), {recursive: true});
  mkdirSync(join(root, "out"), {recursive: true});
  writeFileSync(join(root, "out", "b.txt"), "done\n", "utf8");

  const policyPath = join(root, "demo.policy.json");
  writeFileSync(
    policyPath,
    JSON.stringify(
      {
        name: "demo",
        domain: "test",
        context: POLICY_CONTEXT,
        env_notes: {summary: "禁止删除文件；只改自己的分片。"},
      },
      null,
      2,
    ),
    "utf8",
  );

  writeFileSync(
    join(capitalist, "runtime", "state.json"),
    JSON.stringify({
      version: 2,
      target: "演示任务",
      policy: "demo",
      policy_path: policyPath,
      next_action: "继续实施",
      created_at: new Date().toISOString(),
      retry_resets: {"*": ""},
    }),
    "utf8",
  );

  /*
   * 三条派生链，三种状态：
   *   链 D-a1  重派两次后 done，台账里没有确认 -> done_unverified
   *   链 D-b1  done 且有四项证据齐全的 confirmed -> done_verified
   *   链 D-c1  review（报完成待确认）-> done_unverified
   *
   * `lineage` 是链首单 id：同一条链上的重派共用一个节点，这是任务树里的“一件事”。
   */
  const rows = [
    {
      id: "D-a1",
      at: "2026-01-01T00:00:00.000Z",
      lineage: "D-a1",
      shard: "shard-a",
      action: "改 src/a.ts，只动这个文件",
      status: "done",
      attempt: 1,
      note: "改好了"
    },
    {
      id: "D-b1",
      at: "2026-01-01T00:01:00.000Z",
      lineage: "D-b1",
      shard: "shard-b",
      action: "改 src/b.ts",
      status: "done",
      attempt: 1,
      note: "改好了"
    },
    {
      id: "D-c1",
      at: "2026-01-01T00:02:00.000Z",
      lineage: "D-c1",
      shard: "shard-c",
      action: "改 src/c.ts",
      status: "review",
      attempt: 1
    },
    {
      id: "D-a2",
      at: "2026-01-01T00:03:00.000Z",
      lineage: "D-a1",
      shard: "shard-a",
      action: "改 src/a.ts，只动这个文件",
      status: "failed",
      attempt: 2
    },
    {
      id: "D-a3",
      at: "2026-01-01T00:04:00.000Z",
      lineage: "D-a1",
      shard: "shard-a",
      action: "改 src/a.ts，只动这个文件",
      status: "done",
      attempt: 3,
      note: "重派后完成"
    },
  ];
  writeFileSync(join(capitalist, "inbox", "dispatch.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  writeFileSync(
    join(capitalist, "ledger", "ledger.jsonl"),
    JSON.stringify({
      id: "L1",
      claim: "shard-b 已实测核对",
      verdict: "confirmed",
      evidence: {baseline: "b1", probe: "p1", diff: "d1", repro: "r1"},
      at: "2026-01-01T00:05:00.000Z",
    }) + "\n",
    "utf8",
  );

  writeFileSync(
    join(capitalist, "ledger", "direct.jsonl"),
    [
      JSON.stringify({
        at: "2026-01-01T00:06:00.000Z",
        at_ts: 1,
        type: "direct",
        text: "把按钮放到框内",
        shard: "shard-a",
        consumed: false
      }),
      JSON.stringify({
        at: "2026-01-01T00:07:00.000Z",
        at_ts: 2,
        type: "direct",
        text: "这条已经做过了",
        shard: null,
        consumed: true,
        consumed_by: "D-a1"
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(capitalist, "inbox", "qa.jsonl"),
    JSON.stringify({
      id: "Q1",
      type: "ask",
      status: "open",
      at: "2026-01-01T00:08:00.000Z",
      text: "右栏这两条归谁？",
      shard: ""
    }) + "\n",
    "utf8",
  );

  // 噪声（调度节拍、心跳）+ 一条决策（监工下达的指令）
  const events = [];
  for (let i = 0; i < 40; i += 1) {
    events.push({at: "2026-01-01T00:09:00.000Z", event: "supervisor_tick", n: i});
  }
  events.push({at: "2026-01-01T00:00:00.000Z", event: "supervisor_instruct", text: "先做 shard-a，再做 shard-c"});
  events.push({at: "2026-01-01T00:10:00.000Z", event: "heartbeat", pid: 1});
  events.push({
    at: "2026-01-01T00:11:00.000Z",
    event: "dispatch_open",
    dispatch: "D-b1",
    shard: "shard-b",
    action: "改 src/b.ts"
  });
  writeFileSync(join(capitalist, "ledger", "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

  return {root, policy: PolicyModel.of().loadPolicy(policyPath), policyPath};
}

test("快照：需求原文、每条链的状态、插话、提问、重派计数都在", () => {
  const {root, policy} = makeRoot();
  const snap = ReloadCompareService.of().buildReloadSnapshot(root, policy, 1);

  assert.equal(snap.target, "演示任务");

  // 需求原文逐字保留（守卫 context 与每单 action）
  const ctxReq = snap.requirements.find((r) => r.source === "policy.context");
  assert.equal(ctxReq.text, POLICY_CONTEXT);
  assert.ok(snap.requirements.some((r) => r.source === "派单 D-c1" && r.text.includes("改 src/c.ts")));

  const byKey = Object.fromEntries(snap.items.map((i) => [i.key, i]));
  assert.equal(byKey["D-a1"].state, "done_unverified", "done 但无记录确认 -> 未验证");
  assert.equal(byKey["D-b1"].state, "done_verified", "有四项证据的 confirmed -> 已验证");
  assert.equal(byKey["D-c1"].state, "done_unverified", "review -> 未验证");
  assert.equal(byKey["D-a1"].retries, 2, "派过三次，重派两次");
  assert.equal(byKey["D-a1"].failures, 0, "最后一条 done 后连续失败清零");

  // 只保留未消费的插话；已消费的不再带入
  assert.equal(snap.directives.length, 1);
  assert.ok(snap.directives[0].text.includes("按钮"));

  // 未裁决提问原样保留
  assert.equal(snap.asks.length, 1);
  assert.equal(snap.asks[0].id, "Q1");

  // 决策结论里有监工下达的指令
  assert.ok(snap.decisions.some((d) => d.kind === "instruct" && d.text.includes("先做 shard-a")));

  // 文件边界与禁止事项（原文行）
  assert.ok(snap.boundaries.some((b) => b.includes("禁止删除文件")));
});

test("压缩：去除心跳与调度节拍，保留需求原文与待复验清单", () => {
  const {root, policy} = makeRoot();
  const snap = ReloadCompareService.of().buildReloadSnapshot(root, policy, 1);
  const out = ReloadCompareService.of().buildReloadContext(snap);

  assert.ok(out.text.includes("禁止 git 写操作"), "需求原文必须原样出现");
  assert.ok(out.text.includes("待复验"), "待复验清单要有独立小节");
  assert.ok(out.text.includes("D-a1"), "未验证的条目要点名");
  assert.ok(!out.text.includes("supervisor_tick"), "心跳/tick 不得进简报");
  assert.ok(!out.text.includes("心跳"), "心跳不得进简报");
  assert.ok(snap.metrics.events_dropped >= 41, "40 条 tick + 1 条心跳应被丢弃");
  assert.ok(out.chars < snap.metrics.before_chars, "压缩后必须比原始记录小");
});

test("恢复计划：已验证跳过，未验证必派复验，且不重复派", () => {
  const {root, policy} = makeRoot();
  const snap = ReloadCompareService.of().buildReloadSnapshot(root, policy, 1);
  const plan = ReloadCompareService.of().buildResumePlan(snap);

  assert.deepEqual(plan.skip.map((s) => s.key), ["D-b1"]);
  assert.deepEqual(plan.reverify.map((r) => r.key).sort(), ["D-a1", "D-c1"]);

  mkdirSync(join(root, ".capitalist", "reload"), {recursive: true});
  writeFileSync(join(root, ".capitalist", "reload", "resume.json"), JSON.stringify(plan), "utf8");
  const first = ReloadCompareService.of().applyResumePlan(root, () => {
  });
  assert.equal(first, 2, "两条未验证，对应两张复验派单");

  const rows = DispatchReadsModel.of().readDispatches(root);
  const reverify = rows.filter((d) => d.source === "reverify");
  assert.equal(reverify.length, 2);
  assert.ok(reverify.every((d) => d.action.includes("复验（不是重做）")));

  const second = ReloadCompareService.of().applyResumePlan(root, () => {
  });
  assert.equal(second, 0, "已存在进行中复验派单时不得重复派发");

  // 复验单结束后：条目转为已验证，不再派
  const rows2 = DispatchReadsModel.of().readDispatches(root).map((d) => (d.source === "reverify" ? {
    ...d,
    status: "done",
    done_at: new Date().toISOString()
  } : d));
  writeFileSync(join(root, ".capitalist", "inbox", "dispatch.jsonl"), rows2.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  const third = ReloadCompareService.of().applyResumePlan(root, () => {
  });
  assert.equal(third, 0);
  const after = ReloadContractService.of().readResumePlan(root);
  assert.equal(after.state["D-a1"].state, "verified");
  assert.equal(after.state["D-c1"].state, "verified");
});

test("复验结束后，新一次重载把复验派单记为已验证（不重复复验）", () => {
  const {root, policy} = makeRoot();
  const snap1 = ReloadCompareService.of().buildReloadSnapshot(root, policy, 1);
  const plan = ReloadCompareService.of().buildResumePlan(snap1);
  mkdirSync(join(root, ".capitalist", "reload"), {recursive: true});
  writeFileSync(join(root, ".capitalist", "reload", "resume.json"), JSON.stringify(plan), "utf8");
  ReloadCompareService.of().applyResumePlan(root, () => {
  });

  const rows = DispatchReadsModel.of().readDispatches(root).map((d) =>
    d.source === "reverify" ? {...d, status: "done", done_at: new Date().toISOString()} : d,
  );
  writeFileSync(join(root, ".capitalist", "inbox", "dispatch.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  ReloadCompareService.of().applyResumePlan(root, () => {
  });

  const snap2 = ReloadCompareService.of().buildReloadSnapshot(root, policy, 2);
  const byKey = Object.fromEntries(snap2.items.map((i) => [i.key, i]));
  assert.equal(byKey["D-a1"].state, "done_verified", "复验派单结束后视为已验证");
  assert.equal(byKey["D-c1"].state, "done_verified");
  const plan2 = ReloadCompareService.of().buildResumePlan(snap2);
  assert.equal(plan2.reverify.length, 0, "已验证的不得再进复验清单");
});

test("重载：代次递增、换会话、结束清标记、active 会被看到", async () => {
  const {root, policy} = makeRoot();

  const sum1 = await SupervisorContextService.of().beginReload(root, policy, {compress: true});
  assert.equal(sum1.gen, 1);
  assert.match(sum1.session_id, /^capitalist-chat-w[0-9a-f]{8}-r1$/, "本工作区的第一次重载");
  assert.equal(sum1.skip, 1);
  assert.equal(sum1.reverify, 2);
  assert.ok(existsSync(ReloadPathsModel.of().snapshotPath(root)));
  const ctxText = readFileSync(join(root, ".capitalist", "reload", "context.md"), "utf8");
  assert.ok(ctxText.includes("以派单为准"), "简报要声明冲突时以派单为准");
  assert.equal(ReloadContractService.of().reloadStatus(root).active, false, "重载结束后必须清除标记");
  assert.equal(ReloadContractService.of().reloadSessionId(root), sum1.session_id);

  const sum2 = await SupervisorContextService.of().beginReload(root, policy, {compress: true});
  assert.equal(sum2.gen, 2);
  assert.match(ReloadContractService.of().reloadSessionId(root), /^capitalist-chat-w[0-9a-f]{8}-r2$/, "换代次必须换会话");
  assert.notEqual(sum2.session_id, sum1.session_id, "两代会话 id 不同");
});

test("崩溃留下的 active 标记会过期清理", () => {
  const {root} = makeRoot();
  const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
  mkdirSync(join(root, ".capitalist", "reload"), {recursive: true});
  const marker = join(root, ".capitalist", "reload", "active.json");
  writeFileSync(marker, JSON.stringify({
    gen: 3,
    phase: "compress",
    pid: 1,
    started_at: "2020-01-01T00:00:00.000Z",
    at_ts: 1
  }), "utf8");
  JsonFileUtils.of().forgetJson(marker); // 测试直写文件绕过 writeJson 的读缓存，先失效再读
  const st = ReloadContractService.of().reloadStatus(root);
  assert.equal(st.active, false, "过期标记不能算重载中");
  assert.equal(existsSync(marker), false, "过期标记应被清除");

  writeFileSync(marker, JSON.stringify({
    gen: 4,
    phase: "compress",
    pid: process.pid,
    started_at: new Date().toISOString(),
    at_ts: Date.now() / 1000
  }), "utf8");
  JsonFileUtils.of().forgetJson(marker);
  assert.equal(ReloadContractService.of().reloadStatus(root).active, true);
  assert.equal(ReloadContractService.of().reloadStatus(root).phase, "compress");
});
