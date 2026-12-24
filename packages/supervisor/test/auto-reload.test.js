const {ChatObserveService} = require("../dist/service/channel/ChatObserveService.js");
const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {PolicyModel} = require("../dist/model/policy/PolicyModel.js");
const {LIMITS, SupervisorContextService} = require("../dist/service/context/SupervisorContextService.js");
const CAPITALIST_CTX_RELOAD_RATIO = LIMITS.capitalistCtxReloadRatio;
const {ReloadCompareService} = require("../dist/service/context/ReloadCompareService.js");
const {ReloadContractService} = require("../dist/service/context/ReloadContractService.js");
const {ReloadPathsModel} = require("../dist/model/context/ReloadPathsModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

test("数值解析：result 行里的 contextUsed 与 contextWindow 能读出来", () => {
  const line = {
    type: "result",
    _meta: {"example.ai/contextUsed": 172000},
    modelUsage: {"deepseek-v4.1": {contextWindow: 200000, input_tokens: 1}},
  };
  const u = ChatObserveService.of().contextUsageOfResult(line);
  assert.equal(u.used, 172000);
  assert.equal(u.window, 200000);
});

test("数值解析：没有数值时一律 null，不用 0 代替", () => {
  assert.deepEqual(ChatObserveService.of().contextUsageOfResult({type: "result"}), {used: null, window: null});
  assert.deepEqual(ChatObserveService.of().contextUsageOfResult(null), {used: null, window: null});
  // 空串 / 负数 / 非数字都算“没有数值”
  assert.equal(ChatObserveService.of().contextUsageOfResult({_meta: {"x.ai/contextUsed": 0}}).used, null);
  assert.equal(ChatObserveService.of().contextUsageOfResult({_meta: {"x.ai/contextUsed": -5}}).used, null);
  assert.equal(ChatObserveService.of().contextUsageOfResult({_meta: {"x.ai/contextUsed": "abc"}}).used, null);
  assert.equal(ChatObserveService.of().contextUsageOfResult({modelUsage: {m: {contextWindow: 0}}}).window, null);
});

test("超限判定：有真实数值、占比达标、已达下限，三者齐备才触发", () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ctxreload-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  /* 生效上限 = min(配置, 模型窗口)。这里只配 200k，模型窗口未上报。
     heartbeat_ts 是 loadSupervisor 的存活判据；缺少整份记录时会被视为不存在。 */
  writeFileSync(
    join(root, ".capitalist", "runtime", "supervisor.json"),
    JSON.stringify({heartbeat_ts: Date.now() / 1000, supervisor_context_limit: 200_000}),
    "utf8",
  );

  // 没有任何数值：不触发
  assert.equal(SupervisorContextService.of().shouldAutoReload(root).hit, false);

  // 有数值但已用量低于下限：不触发（避免小会话误报）
  SupervisorContextService.of().recordSupervisorContext(root, {used: 10_000, window: 200_000});
  assert.equal(SupervisorContextService.of().shouldAutoReload(root).hit, false);

  // 占比未达阈值：不触发
  SupervisorContextService.of().recordSupervisorContext(root, {used: 120_000, window: 200_000});
  const mid = SupervisorContextService.of().shouldAutoReload(root);
  assert.equal(mid.hit, false);
  assert.ok(mid.reason.includes("未达阈值"));

  // 占比达标（按配置上限 200k 折算）：触发
  SupervisorContextService.of().recordSupervisorContext(root, {used: 170_000, window: 0});
  const hit = SupervisorContextService.of().shouldAutoReload(root);
  assert.equal(hit.hit, true, `170k / 200k 应达 ${CAPITALIST_CTX_RELOAD_RATIO}`);
  assert.ok(hit.reason.includes("170000"));
  assert.ok(hit.reason.includes("200000"), "判定理由要写出生效上限");

  // 没有真实数值的写入被拒绝：文件保持上一次的内容
  SupervisorContextService.of().recordSupervisorContext(root, {used: 0, window: 200_000});
  assert.equal(SupervisorContextService.of().readSupervisorContext(root).used, 170_000);
});

test("超限判定：已有重载在进行中时不重复触发", () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ctxreload2-"));
  SupervisorContextService.of().recordSupervisorContext(root, {used: 180_000, window: 200_000});
  assert.equal(SupervisorContextService.of().shouldAutoReload(root).hit, true);

  mkdirSync(join(root, ".capitalist", "reload"), {recursive: true});
  writeFileSync(
    join(root, ".capitalist", "reload", "active.json"),
    JSON.stringify({
      gen: 1,
      phase: "compress",
      pid: process.pid,
      started_at: new Date().toISOString(),
      at_ts: Date.now() / 1000
    }),
    "utf8",
  );
  JsonFileUtils.of().forgetJson(ReloadPathsModel.of().activePath(root)); // 直写文件不经过 writeJson，先失效读缓存再判定
  const again = SupervisorContextService.of().shouldAutoReload(root);
  assert.equal(again.hit, false, "重载已在进行中，不得重复触发");
});

function makeOrderRoot() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-order-"));
  const capitalist = join(root, ".capitalist");
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(capitalist, _d), {recursive: true});
  mkdirSync(join(root, "out"), {recursive: true});
  writeFileSync(join(root, "out", "b.txt"), "done\n", "utf8");

  const policyPath = join(root, "demo.policy.json");
  writeFileSync(
    policyPath,
    JSON.stringify({
      name: "demo",
      domain: "test",
      context: "工作根 demo。",
    }),
    "utf8",
  );
  writeFileSync(
    join(capitalist, "runtime", "state.json"),
    JSON.stringify({
      version: 2,
      target: "顺序演示",
      policy: "demo",
      policy_path: policyPath,
      next_action: "继续实施",
      created_at: new Date().toISOString(),
      retry_resets: {"*": ""},
    }),
    "utf8",
  );

  // 记录行序 = 原始下发顺序：c 最先，a 最后。c 与 a 都停在 review（报完成待确认）。
  // 每单各有一条派生链（lineage 即自身），节点身份即派单 id。
  const rows = [
    {
      id: "D-c1",
      at: "2026-01-01T00:00:00.000Z",
      shard: "shard-c",
      action: "改 src/c.ts",
      status: "review",
      attempt: 1,
      lineage: "D-c1"
    },
    {
      id: "D-b1",
      at: "2026-01-01T00:01:00.000Z",
      shard: "shard-b",
      action: "改 src/b.ts",
      status: "done",
      attempt: 1,
      lineage: "D-b1"
    },
    {
      id: "D-a1",
      at: "2026-01-01T00:02:00.000Z",
      shard: "shard-a",
      action: "改 src/a.ts",
      status: "review",
      attempt: 1,
      lineage: "D-a1"
    },
  ];
  writeFileSync(join(capitalist, "inbox", "dispatch.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  // shard-b 已结束且记录四项证据齐全 -> done_verified，不占恢复次序、不进复验清单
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

  writeFileSync(join(capitalist, "ledger", "thread-no.json"), JSON.stringify({
    next: 3,
    ids: {"shard-a": 1, "shard-c": 2, "shard-b": 3}
  }), "utf8");

  return {root, policy: PolicyModel.of().loadPolicy(policyPath)};
}

test("快照记录进行中派单的原始下发顺序（记录行序），只收进行中的派单", () => {
  const {root, policy} = makeOrderRoot();
  const snap = ReloadCompareService.of().buildReloadSnapshot(root, policy, 1);

  // dispatch_order：记录行序，且只收进行中（review）；done 的 D-b1 不进
  assert.deepEqual(
    snap.dispatch_order.map((d) => d.id),
    ["D-c1", "D-a1"],
  );
  assert.equal(snap.dispatch_order[0].status, "review");
  assert.equal(snap.dispatch_order[1].status, "review");

  // resume_order：按第一张派单的行序，未完成条目在前；已完成的不占恢复次序
  assert.deepEqual(snap.resume_order, ["D-c1", "D-a1"]);
});

test("恢复顺序按原始下发顺序，不按任务编号、不按守卫顺序", () => {
  const {root, policy} = makeOrderRoot();
  const snap = ReloadCompareService.of().buildReloadSnapshot(root, policy, 1);
  const plan = ReloadCompareService.of().buildResumePlan(snap);

  assert.deepEqual(plan.reverify.map((r) => r.key), ["D-c1", "D-a1"]);
  // 进行中单没有被判成 pending：进行中单已有派单，恢复的是复验，而非再派一张业务单
  assert.deepEqual(plan.pending.map((p) => p.key), []);
});

test("applyResumePlan 按原始下发顺序建复验单（记录里 c 的复验单在 a 前面）", () => {
  const {root, policy} = makeOrderRoot();
  const snap = ReloadCompareService.of().buildReloadSnapshot(root, policy, 1);
  const plan = ReloadCompareService.of().buildResumePlan(snap);
  mkdirSync(join(root, ".capitalist", "reload"), {recursive: true});
  writeFileSync(join(root, ".capitalist", "reload", "resume.json"), JSON.stringify(plan), "utf8");

  const made = ReloadCompareService.of().applyResumePlan(root, () => {
  });
  assert.equal(made, 2);
  const rows = readFileSync(join(root, ".capitalist", "inbox", "dispatch.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const reverify = rows.filter((r) => r.source === "reverify");
  assert.equal(reverify.length, 2);
  /* 复验单正文带的是被复验派单的原要求，节点标识（D-c1）不写进正文，因此按原要求认单。 */
  const order = reverify.map((r) => (r.action.includes("src/c.ts") ? "c" : "a"));
  assert.deepEqual(order, ["c", "a"], "先给最早下发的 shard-c 建复验单");
});

test("重载标记带触发来源；自动重载记 context_overflow，结束后清理", async () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-trigger-"));
  const capitalist = join(root, ".capitalist");
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(capitalist, _d), {recursive: true});
  mkdirSync(join(root, "out"), {recursive: true});
  writeFileSync(join(root, "out", "b.txt"), "done\n", "utf8");
  /* 配置 200k：180k 已用才够 85% 阈值。 */
  writeFileSync(join(capitalist, "runtime", "supervisor.json"), JSON.stringify({supervisor_context_limit: 200_000}), "utf8");
  const policyPath = join(root, "demo.contract.json");
  writeFileSync(
    policyPath,
    JSON.stringify({
      name: "demo",
      domain: "test",
      context: "工作根 demo。",
      stages: [{id: "S1", name: "实施", next: "做", done: {type: "file_exists", path: "out/b.txt", msg: "缺 b"}}],
    }),
    "utf8",
  );
  writeFileSync(
    join(capitalist, "runtime", "state.json"),
    JSON.stringify({
      version: 2,
      target: "触发来源演示",
      policy: "demo",
      policy_path: policyPath,
      stage: "S1",
      next_action: "继续",
      created_at: new Date().toISOString(),
      retry_resets: {"*": ""},
    }),
    "utf8",
  );
  const policy = PolicyModel.of().loadPolicy(policyPath);

  // 手动重载：trigger = manual
  await SupervisorContextService.of().beginReload(root, policy, {holdSec: 0});
  assert.equal(ReloadContractService.of().reloadStatus(root).active, false);
  assert.ok(existsSync(join(root, ".capitalist", "reload", "snapshot.json")));
  const events = readFileSync(join(capitalist, "ledger", "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const manual = events.filter((e) => e.event === "supervisor_reload").pop();
  assert.equal(manual.trigger, "manual");

  // 自动重载：trigger = context_overflow
  SupervisorContextService.of().recordSupervisorContext(root, {used: 180_000, window: 200_000});
  assert.equal(SupervisorContextService.of().shouldAutoReload(root).hit, true);
  await SupervisorContextService.of().beginReload(root, policy, {holdSec: 0, trigger: "context_overflow"});
  const events2 = readFileSync(join(capitalist, "ledger", "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const auto = events2.filter((e) => e.event === "supervisor_reload").pop();
  assert.equal(auto.trigger, "context_overflow");
});
