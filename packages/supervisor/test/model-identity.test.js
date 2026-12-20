/**
 * 模型身份归一与请求/实际一致性核对。
 *
 * 回归两类问题：
 *   1. 同一模型在请求参数与 stream 回报中的拼写不同（hy4flash-free 与 hy4-flash-free）时，
 *      看板展示名归一到请求 id，运行阶段与 result 落盘后保持稳定，不再反复变化；
 *   2. 宿主将请求别名静默解析为另一身份（hy4free 解析为 hy4std 或 hy4）时，用量行标记为 substituted，
 *      ReapService 立即终止进程，并将派单按模型调度失败写入 give_up，不进入重试裁决；
 *      拼写变体（hy4-flash-free 与 hy4flash-free）不属于模型更换，不得触发失败。
 */

const test = require("node:test");
const assert = require("node:assert");
const {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {ModelIdentityRules} = require("../dist/model/rules/ModelIdentityRules.js");
const {UsageService} = require("../dist/service/usage/UsageService.js");
const {ReapService} = require("../dist/service/loop/worker/ReapService.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {MODEL_SCHEDULE_FAILED_TEXT} = require("../dist/model/rules/ModelIdentityRules.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");


function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-model-identity-"));
  RootInitModel.of().createTaskRoot({target: "模型身份", policySpec: "minimal", root, supervisor: false});
  return root;
}

function makeDispatch(root, id = "1-1") {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date().toISOString(),
    stage: "build",
    action: "做点事",
    status: "claimed",
    shard: "s1",
  });
  return id;
}

// 直接写入一条带 model 与绝对日志路径的进程记录；registerWorker 原样保存传入对象。
function makeWorker(root, {id = "1-P1", dispatch = "1-1", model = "", status = "exited", log}) {
  const logPath = log || join(root, "workers", id, "output.log");
  mkdirSync(join(logPath, ".."), {recursive: true});
  const now = new Date().toISOString();
  WorkersModel.of().registerWorker(root, {
    id,
    host: "codebuddy",
    pid: 0,
    session: id,
    dispatch,
    shard: "s1",
    model,
    started_at: now,
    heartbeat_at: now,
    heartbeat_ts: Date.now(),
    status,
    log: logPath,
  });
  return WorkersModel.of().loadWorker(root, id);
}

function writeLog(w, lines) {
  writeFileSync(w.log, lines.join("\n") + "\n", "utf8");
}

function assistantLine({id = "m1", model, input = 100, output = 20, ts = "2026-12-12T01:00:00.000Z"}) {
  return JSON.stringify({
    type: "assistant",
    __timestamp: ts,
    message: {
      id,
      model,
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
}

function initLine(model) {
  return JSON.stringify({type: "system", subtype: "init", model});
}

function resultLine(modelKey) {
  return JSON.stringify({
    type: "result",
    __timestamp: "2026-12-12T01:05:00.000Z",
    usage: {input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0},
    modelUsage: {
      [modelKey]: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        contextWindow: 960000,
        maxOutputTokens: 64000,
      },
    },
    duration_ms: 1234,
    num_turns: 1,
    total_cost_usd: 0,
  });
}

function eventsOf(root) {
  const file = LedgerModel.of().eventsPath(root);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("身份键忽略大小写与分隔符，拼写变体判同一身份", () => {
  const rules = ModelIdentityRules.of();
  assert.equal(rules.identityKey("hy4-flash-free"), rules.identityKey("hy4flash-free"));
  assert.equal(rules.identityKey("Hy4_Flash.Free"), rules.identityKey("hy4flashfree"));
  assert.ok(rules.sameIdentity("hy4-flash-free", "hy4flash-free"));
  assert.ok(!rules.sameIdentity("hy4free", "hy4"));
  assert.equal(rules.classify("hy4flash-free", "hy4flash-free"), "matched");
  assert.equal(rules.classify("hy4flash-free", "hy4-flash-free"), "spelling_variant");
  assert.equal(rules.classify("hy4free", "hy4"), "substituted");
  assert.equal(rules.classify("", "hy4"), "unknown");
  assert.deepEqual(rules.substitutedModels("hy4flash-free", ["hy4-flash-free", "hy4flash-free"]), []);
  assert.deepEqual(rules.substitutedModels("hy4free", ["hy4std", "hy4"]), ["hy4std", "hy4"]);
});

test("resolve：变体归一到请求 id，跨身份替换保留实际模型并输出说明", () => {
  const rules = ModelIdentityRules.of();

  const variant = rules.resolve({requested: "hy4flash-free", observed: "hy4-flash-free", allObserved: ["hy4-flash-free"]});
  assert.equal(variant.resolution, "spelling_variant");
  assert.equal(variant.model, "hy4flash-free", "拼写变体的展示名归一到请求 id");
  assert.equal(variant.notice, "");

  const replaced = rules.resolve({requested: "hy4free", observed: "hy4", allObserved: ["hy4std", "hy4"]});
  assert.equal(replaced.resolution, "substituted");
  assert.equal(replaced.model, "hy4", "跨身份替换时展示实际计费模型");
  assert.match(replaced.notice, /hy4free/);
  assert.match(replaced.notice, /hy4/);
  assert.match(replaced.notice, /hy4std/);

  const routed = rules.resolve({
    requested: "fast-model",
    observed: "deepseek-v4.1-flash",
    allObserved: ["deepseek-v4.1-flash"],
    routedAliases: ["fast-model"],
  });
  assert.equal(routed.resolution, "matched", "监工自有路由别名解析出的具体模型不视为替换");
  assert.equal(routed.model, "deepseek-v4.1-flash");
});

test("workerUsage：运行中仅有 stream 拼写变体回报时，模型名仍稳定显示请求 id", () => {
  UsageService.of().__resetUsageCache();
  const root = sandbox();
  makeDispatch(root);
  const w = makeWorker(root, {id: "7-P1", model: "hy4flash-free", status: "running"});
  writeLog(w, [assistantLine({model: "hy4-flash-free"})]);

  const row = UsageService.of().workerUsageRow(w, [], root);
  assert.equal(row.model, "hy4flash-free");
  assert.equal(row.model_requested, "hy4flash-free");
  assert.equal(row.model_observed, "hy4-flash-free");
  assert.equal(row.model_resolution, "spelling_variant");
  assert.equal(row.source, "stream");

  // 拼写变体不属于更换：不得中止进程，也不得将派单判定为失败。
  ReapService.of().handleModelResolution(root, w, row);
  const sameDispatch = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === "1-1");
  assert.equal(sameDispatch.status, "claimed");
  assert.equal(eventsOf(root).some((e) => e.event === "dispatch_model_blocked"), false);
});

test("workerUsage：hy4free 被解析为另一身份时直接判定模型调度失败并写入 give_up，同一进程只处置一次", () => {
  UsageService.of().__resetUsageCache();
  const root = sandbox();
  makeDispatch(root, "2-1");
  const w = makeWorker(root, {id: "2-P1", dispatch: "2-1", model: "hy4free", status: "running"});
  writeLog(w, [initLine("hy4std"), assistantLine({id: "a1", model: "hy4std"}), assistantLine({id: "a2", model: "hy4"})]);

  const row = UsageService.of().workerUsageRow(w, [], root);
  assert.equal(row.model, "hy4");
  assert.equal(row.model_requested, "hy4free");
  assert.equal(row.model_observed, "hy4");
  assert.equal(row.model_resolution, "substituted");
  assert.match(row.model_notice, /请求模型“hy4free”/);
  assert.match(row.model_notice, /实际回报模型“hy4”/);

  // 运行中刷新与收尾均会调用：去重保证同一进程只处置一次。
  ReapService.of().handleModelResolution(root, w, row);
  ReapService.of().handleModelResolution(root, w, row);

  const after = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === "2-1");
  assert.equal(after.status, "failed");
  assert.equal(after.retry_verdict, "give_up", "确定性的模型替换不进入重试裁决");
  assert.equal(after.retry_why, MODEL_SCHEDULE_FAILED_TEXT);
  assert.equal(after.note, MODEL_SCHEDULE_FAILED_TEXT);

  const blocked = eventsOf(root).filter((e) => e.event === "dispatch_model_blocked");
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].reason, MODEL_SCHEDULE_FAILED_TEXT);
  assert.equal(blocked[0].requested, "hy4free");
  assert.equal(blocked[0].actual, "hy4");
  assert.equal(blocked[0].worker, "2-P1");

  const workerAfter = WorkersModel.of().loadWorker(root, "2-P1");
  assert.equal(workerAfter.status, "failed");
  assert.equal(workerAfter.stop_reason, MODEL_SCHEDULE_FAILED_TEXT);
});

test("workerUsage：result 行 modelUsage 键与请求一致时判定为 matched", () => {
  UsageService.of().__resetUsageCache();
  const root = sandbox();
  makeDispatch(root, "3-1");
  const w = makeWorker(root, {id: "3-P1", dispatch: "3-1", model: "hy4flash-free"});
  writeLog(w, [assistantLine({model: "hy4-flash-free"}), resultLine("hy4flash-free")]);

  const row = UsageService.of().workerUsageRow(w, [], root);
  assert.equal(row.source, "result");
  assert.equal(row.model, "hy4flash-free");
  assert.equal(row.model_resolution, "matched");
  assert.equal(row.input_tokens, 100);
});

test("workerUsage：日志尚未生成时保留请求模型，一致性为 unknown", () => {
  UsageService.of().__resetUsageCache();
  const root = sandbox();
  makeDispatch(root, "4-1");
  const w = makeWorker(root, {id: "4-P1", dispatch: "4-1", model: "hy4flash-free", status: "starting"});

  const row = UsageService.of().workerUsageRow(w, [], root);
  assert.equal(row.model, "hy4flash-free");
  assert.equal(row.model_requested, "hy4flash-free");
  assert.equal(row.model_observed, "");
  assert.equal(row.model_resolution, "unknown");
  assert.equal(row.reported, false);
});

test("workerUsage：modelUsage 含辅助模型键但主模型一致时不视为替换，避免误判终止", () => {
  UsageService.of().__resetUsageCache();
  const root = sandbox();
  makeDispatch(root, "6-1");
  const w = makeWorker(root, {id: "6-P1", dispatch: "6-1", model: "hy4flash-free"});
  const resultWithAux = JSON.stringify({
    type: "result",
    __timestamp: "2026-12-20T10:00:00.000Z",
    usage: {input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0},
    modelUsage: {
      "hy4flash-free": {inputTokens: 10, outputTokens: 5, contextWindow: 960000, maxOutputTokens: 64000},
      "some-aux-model": {inputTokens: 1, outputTokens: 1, contextWindow: 32000, maxOutputTokens: 8000},
    },
    duration_ms: 100,
    num_turns: 1,
    total_cost_usd: 0,
  });
  writeLog(w, [assistantLine({model: "hy4-flash-free"}), resultWithAux]);

  const row = UsageService.of().workerUsageRow(w, [], root);
  assert.equal(row.model, "hy4flash-free");
  assert.equal(row.model_resolution, "matched", "辅助模型键不能触发跨身份替换");

  ReapService.of().handleModelResolution(root, w, row);
  const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === "6-1");
  assert.equal(d.status, "claimed", "一致时不得中止进程或判定失败");
  assert.equal(eventsOf(root).some((e) => e.event === "dispatch_model_blocked"), false);
});

test("workerUsage：仅有 init 行且已解析为另一身份时也判定为 substituted，支持首次生成前中止", () => {
  UsageService.of().__resetUsageCache();
  const root = sandbox();
  makeDispatch(root, "8-1");
  const w = makeWorker(root, {id: "8-P1", dispatch: "8-1", model: "hy4free", status: "running"});
  writeLog(w, [initLine("hy4std")]);

  const row = UsageService.of().workerUsageRow(w, [], root);
  assert.equal(row.model_observed, "hy4std");
  assert.equal(row.model_resolution, "substituted");

  ReapService.of().handleModelResolution(root, w, row);
  const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === "8-1");
  assert.equal(d.status, "failed");
  assert.equal(d.retry_verdict, "give_up");
  assert.equal(d.retry_why, MODEL_SCHEDULE_FAILED_TEXT);
});

test("combine：汇总行合并一致性，任一行存在跨身份替换即标记为 substituted 并保留说明", () => {
  UsageService.of().__resetUsageCache();
  const root = sandbox();
  makeDispatch(root, "5-1");
  const w1 = makeWorker(root, {id: "5-P1", dispatch: "5-1", model: "hy4flash-free"});
  writeLog(w1, [assistantLine({id: "m1", model: "hy4-flash-free"})]);
  const w2 = makeWorker(root, {id: "5-P2", dispatch: "5-1", model: "hy4free"});
  writeLog(w2, [initLine("hy4std"), assistantLine({id: "m2", model: "hy4"})]);

  const r1 = UsageService.of().workerUsageRow(w1, [], root);
  const r2 = UsageService.of().workerUsageRow(w2, [], root);
  const merged = UsageService.of().combine("5-1", [r1, r2]);
  assert.equal(merged.model_resolution, "substituted");
  assert.match(merged.model_notice, /hy4free/);

  const variantOnly = UsageService.of().combine("5-2", [r1]);
  assert.equal(variantOnly.model_resolution, "spelling_variant");
  assert.equal(variantOnly.model, "hy4flash-free");
});
