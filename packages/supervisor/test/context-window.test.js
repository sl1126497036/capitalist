/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

process.env.CAPITALIST_USAGE_BALANCE = "0";

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync, mkdtempSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {Limits} = require("../dist/model/guard/Limits.js");
const {UsageService} = require("../dist/service/usage/UsageService.js");
const {SupervisorContextService} = require("../dist/service/context/SupervisorContextService.js");
const {SessionLaneService} = require("../dist/service/judge/SessionLaneService.js");
const {LaneStateService} = require("../dist/service/judge/LaneStateService.js");
const {WindowConfigService} = require("../dist/service/context/WindowConfigService.js");
const MODEL = "deepseek-v4.1-flash";

function emptyRoot() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ctxwin-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  mkdirSync(join(root, ".capitalist", "runtime"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "ledger"), {recursive: true});
  mkdirSync(join(root, ".capitalist", ".root"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "inbox"), {recursive: true});
  writeFileSync(
    join(root, ".capitalist", "runtime", "state.json"),
    JSON.stringify({version: 2, target: "测试", stage: "U1", policy: "", counters: {}}),
  );
  return root;
}

/** 一条 worker 记录及其日志。 */
function withWorker(root, id, log, extra = {}) {
  const file = join(root, ".capitalist", "workers", id, "output.log");
  mkdirSync(join(root, ".capitalist", "workers", id), {recursive: true});
  writeFileSync(file, log);
  writeFileSync(
    join(root, ".capitalist", "workers", id, "record.json"),
    JSON.stringify({
      id,
      host: "codebuddy",
      pid: 0,
      session: id,
      dispatch: extra.dispatch ?? "",
      shard: "",
      stage: "U1",
      started_at: "2026-11-01T00:00:00.000Z",
      heartbeat_at: "2026-11-01T00:01:00.000Z",
      heartbeat_ts: 1793491260,
      status: "done",
      log: file,
      ...extra,
    }),
  );
  const indexFile = join(root, ".capitalist", ".root", "index.jsonl");
  writeFileSync(indexFile, JSON.stringify({id}) + "\n");
  return root;
}

function resultLine(model, window, ctxUsed = 100_000) {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    duration_ms: 1000,
    num_turns: 1,
    total_cost_usd: 0,
    usage: {input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0},
    modelUsage: {
      [model]: {
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        contextWindow: window,
        maxOutputTokens: 8192,
      },
    },
    _meta: {"codebuddy.ai/contextUsed": ctxUsed},
    __timestamp: "2026-11-01T00:00:20.000Z",
  });
}

function assistantLine(model, ctxUsed) {
  return JSON.stringify({
    type: "assistant",
    message: {
      id: "m1",
      model,
      role: "assistant",
      content: [],
      usage: {input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0},
    },
    _meta: {"codebuddy.ai/contextUsed": ctxUsed},
    __timestamp: "2026-11-01T00:00:01.000Z",
  });
}

test("默认表：deepseek-v4.1-flash 记 1M，缺报与 300k 占位值都取默认 1M", () => {
  assert.equal(Limits.of().defaultContextWindow(MODEL), 1_000_000);
  assert.equal(Limits.of().resolveContextWindow(MODEL, null), 1_000_000, "宿主没报");
  assert.equal(Limits.of().resolveContextWindow(MODEL, 0), 1_000_000, "宿主报 0 等于没报");
  assert.equal(Limits.of().resolveContextWindow(MODEL, 300_000), 1_000_000, "300k 是宿主占位值");
  assert.equal(Limits.of().resolveContextWindow(" DeepSeek-V4.1-Flash ", 300_000), 1_000_000, "查表不分大小写");
});

test("宿主报更大的窗口时以宿主为准，不压回 1M", () => {
  assert.equal(Limits.of().resolveContextWindow(MODEL, 2_000_000), 2_000_000);
});

test("没有登记在表里的模型按宿主数值；两边都没有才是 null", () => {
  assert.equal(Limits.of().resolveContextWindow("unknown-model", 300_000), 300_000);
  assert.equal(Limits.of().resolveContextWindow("unknown-model", 200_000), 200_000);
  assert.equal(Limits.of().resolveContextWindow("", null), null);
});

test("worker 数值里的窗口经默认表校正：300k 占位值显示 1M", () => {
  UsageService.of().__resetUsageCache();
  const root = withWorker(emptyRoot(), "W-a", resultLine(MODEL, 300_000));
  const row = UsageService.of().collectWorkerUsage(root)[0];
  assert.equal(row.model, MODEL);
  assert.equal(row.context_used, 100_000);
  assert.equal(row.context_window, 1_000_000);
  // 按模型的原样投影不参与判定，仍是宿主原值。
  assert.equal(row.models[MODEL].context_window, 300_000);
});

test("日志只报 fast-model 别名时，用展示模型校正成 1M", () => {
  UsageService.of().__resetUsageCache();
  const log = [assistantLine("fast-model", 50_000), assistantLine(MODEL, 60_000), resultLine("fast-model", 300_000)].join(
    "\n",
  );
  const root = withWorker(emptyRoot(), "W-b", log);
  const row = UsageService.of().collectWorkerUsage(root)[0];
  assert.equal(row.model, MODEL, "别名换成具体模型");
  assert.equal(row.context_window, 1_000_000);
});

test("宿主没写窗口（只有 assistant 行）时按模型默认表补", () => {
  UsageService.of().__resetUsageCache();
  const root = withWorker(emptyRoot(), "W-c", assistantLine(MODEL, 40_000));
  const row = UsageService.of().collectWorkerUsage(root)[0];
  assert.equal(row.context_window, 1_000_000);
});

function supervisorRoot(configLimit) {
  const root = emptyRoot();
  writeFileSync(
    join(root, ".capitalist", "runtime", "supervisor.json"),
    JSON.stringify({heartbeat_ts: Date.now() / 1000, supervisor_context_limit: configLimit}),
    "utf8",
  );
  return root;
}

test("监工生效上限仍是 min(配置, 模型窗口)，窗口按默认表取", () => {
  const root = supervisorRoot(1_000_000);
  SupervisorContextService.of().recordSupervisorContext(root, {used: 250_000, window: 300_000, model: MODEL});
  const view = SupervisorContextService.of().buildSupervisorContextView(root);
  assert.equal(view.window, 1_000_000, "300k 占位值换成 1M");
  assert.equal(view.limit, 1_000_000, "配置 1M 与模型 1M 取小");
  assert.equal(SupervisorContextService.of().shouldAutoReload(root).hit, false, "250k / 1M = 25%，不到 85%");

  const capped = supervisorRoot(500_000);
  SupervisorContextService.of().recordSupervisorContext(capped, {used: 250_000, window: 300_000, model: MODEL});
  assert.equal(SupervisorContextService.of().buildSupervisorContextView(capped).limit, 500_000, "配置更小时按配置");
});

test("超限判定用同一个生效上限：900k / 1M = 90% 触发", () => {
  const root = supervisorRoot(1_000_000);
  SupervisorContextService.of().recordSupervisorContext(root, {used: 900_000, window: 300_000, model: MODEL});
  const hit = SupervisorContextService.of().shouldAutoReload(root);
  assert.equal(hit.hit, true);
  assert.ok(hit.reason.includes("1000000"), hit.reason);
});

test("会话判定按生效窗口的 60%：默认口径 600k 即 360k，250k 不换代", () => {
  const root = emptyRoot();
  const dispatch = {id: "D-1", shard: "x", action: "做点事"};
  /* 会话按派单派生：基名取任务号。 */
  const laneBase = "capitalist-1";
  const first = SessionLaneService.of().pickLane(root, dispatch);
  assert.equal(first.resume, false);

  SessionLaneService.of().recordLaneUsage(root, first.id, {
    context_used: 250_000,
    context_window: 300_000,
    context_model: MODEL,
  });
  const st = SessionLaneService.of().readLane(root, laneBase);
  // 模型真实窗口为 1M，但未单独设置时生效窗口取默认 600k（真实窗口封顶）。
  assert.equal(LaneStateService.of().laneContextWindow(st, root), 600_000);
  assert.equal(LaneStateService.of().laneTooFull(st, root), false, "250k < 600k × 60% = 360k");

  // 同一份要求、同一会话：没满就续接。
  assert.equal(SessionLaneService.of().pickLane(root, dispatch).resume, true);

  SessionLaneService.of().recordLaneUsage(root, first.id, {
    context_used: 700_000,
    context_window: 300_000,
    context_model: MODEL,
  });
  assert.equal(LaneStateService.of().laneTooFull(SessionLaneService.of().readLane(root, laneBase), root), true, "700k ≥ 360k");
  const next = SessionLaneService.of().pickLane(root, dispatch);
  assert.equal(next.resume, false, "满了就换代");
  /* 会话 id 是 v4 UUID（宿主 --session-id 要求 UUID）；换代必须换一个新 id。 */
  assert.match(
    next.id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    "换代后的会话 id 是 v4 UUID",
  );
  assert.notEqual(next.id, first.id, "换代必须换新会话");
});

test("任务显式窗口优先：设为 1M 后换代线为 600k，不被默认 600k 压低", () => {
  const root = emptyRoot();
  const dispatch = {id: "D-9", shard: "x", action: "做点事"};
  const laneBase = "capitalist-9";
  const first = SessionLaneService.of().pickLane(root, dispatch);
  WindowConfigService.of().writeCtxWindow(root, 1_000_000, laneBase);

  SessionLaneService.of().recordLaneUsage(root, first.id, {
    context_used: 500_000,
    context_window: 300_000,
    context_model: MODEL,
  });
  const st = SessionLaneService.of().readLane(root, laneBase);
  assert.equal(LaneStateService.of().laneContextWindow(st, root), 1_000_000);
  assert.equal(LaneStateService.of().laneTooFull(st, root), false, "500k < 1M × 60% = 600k");
  assert.equal(SessionLaneService.of().pickLane(root, dispatch).resume, true);

  SessionLaneService.of().recordLaneUsage(root, first.id, {
    context_used: 650_000,
    context_window: 300_000,
    context_model: MODEL,
  });
  assert.equal(
    LaneStateService.of().laneTooFull(SessionLaneService.of().readLane(root, laneBase), root),
    true,
    "650k ≥ 600k",
  );
});
