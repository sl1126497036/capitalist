/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

process.env.CAPITALIST_USAGE_BALANCE = "0";

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync, mkdtempSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {TextTallyRules} = require("../dist/model/rules/TextTallyRules.js");
const {UsageService} = require("../dist/service/usage/UsageService.js");
const {SupervisorContextService} = require("../dist/service/context/SupervisorContextService.js");
const MODEL = "deepseek-v4.1-flash";

function emptyRoot() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ctxest-"));
  mkdirSync(join(root, ".capitalist", "workers"), {recursive: true});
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
function withWorker(root, log, status = "done") {
  const id = "W-est";
  mkdirSync(join(root, ".capitalist", "workers", id), {recursive: true});
  const file = join(root, ".capitalist", "workers", id, "output.log");
  writeFileSync(file, log);
  writeFileSync(
    join(root, ".capitalist", "workers", id, "record.json"),
    JSON.stringify({
      id,
      host: "codebuddy",
      pid: 0,
      session: id,
      dispatch: "",
      shard: "",
      stage: "U1",
      started_at: "2026-11-01T00:00:00.000Z",
      heartbeat_at: "2026-11-01T00:01:00.000Z",
      heartbeat_ts: 1793491260,
      status,
      log: file,
    }),
  );
  writeFileSync(join(root, ".capitalist", ".root", "index.jsonl"), JSON.stringify({id}) + "\n");
  return root;
}

function assistantText(text) {
  return JSON.stringify({
    type: "assistant",
    __timestamp: "2026-11-01T00:00:01.000Z",
    message: {
      id: `m-${text.length}`,
      role: "assistant",
      model: MODEL,
      content: [{type: "text", text}],
      usage: {input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0},
    },
  });
}

function toolResultText(text) {
  return JSON.stringify({
    type: "user",
    __timestamp: "2026-11-01T00:00:02.000Z",
    message: {role: "user", content: [{type: "tool_result", tool_use_id: "t1", content: [{type: "text", text}]}]},
  });
}

/**
 * result 行：usage 是整个 turn 的累计值（如 4.8M），不含 contextUsed。
 * 累计值被误当作已用值的情形。
 */
function resultNoCtx(window = 300_000) {
  return JSON.stringify({
    type: "result",
    __timestamp: "2026-11-01T00:00:20.000Z",
    duration_ms: 1000,
    num_turns: 10,
    total_cost_usd: 0,
    usage: {
      input_tokens: 4_862_393,
      output_tokens: 100,
      cache_read_input_tokens: 4_720_576,
      cache_creation_input_tokens: 0
    },
    modelUsage: {[MODEL]: {inputTokens: 4_862_393, outputTokens: 100, contextWindow: window}},
  });
}

function resultWithCtx(used, window = 300_000) {
  return JSON.stringify({
    type: "result",
    __timestamp: "2026-11-01T00:00:20.000Z",
    duration_ms: 1000,
    num_turns: 1,
    total_cost_usd: 0,
    usage: {input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0},
    modelUsage: {[MODEL]: {inputTokens: 1000, outputTokens: 100, contextWindow: window}},
    _meta: {"example.ai/contextUsed": used},
  });
}

test("估算规则：中文 3 字符/token、其余 4 字符/token", () => {
  assert.equal(TextTallyRules.of().estimateTextTokens("a".repeat(400)), 100, "400 个非中文字符 = 100 token");
  assert.equal(TextTallyRules.of().estimateTextTokens("中".repeat(300)), 100, "300 个中文字符 = 100 token");
  assert.equal(TextTallyRules.of().estimateTextTokens("a".repeat(400) + "中".repeat(300)), 200);
  assert.equal(TextTallyRules.of().estimateTextTokens(""), 0);

  const acc = TextTallyRules.of().newTextTally();
  TextTallyRules.of().tallyMessage(acc, {
    content: [
      {type: "thinking", thinking: "aa"},
      {type: "tool_use", id: "t1", name: "Bash", input: {command: "ls"}},
      {type: "tool_result", tool_use_id: "t1", content: [{type: "text", text: "中中中"}]},
    ],
  });
  assert.equal(acc.cjk, 3, "工具结果里的中文计入");
  assert.equal(acc.other, 8, "thinking 与工具参数计入（aa + Bash + ls）");
  assert.equal(TextTallyRules.of().estimateContextTokens(acc), 3, "3/3 + 8/4");
});

test("长会话：无宿主 contextUsed 时按消息估算，不使用 result 的累计 usage", () => {
  UsageService.of().__resetUsageCache();
  const root = withWorker(
    emptyRoot(),
    [
      assistantText("a".repeat(400)),
      toolResultText("中".repeat(300)),
      resultNoCtx(300_000),
    ].join("\n"),
  );
  const row = UsageService.of().collectWorkerUsage(root)[0];
  assert.equal(row.input_tokens, 4_862_393, "累计 usage 仍如实计入消耗");
  assert.equal(row.context_used, 200, "上下文已用取消息估算值，不是 result 累计值");
  assert.equal(row.context_estimate, true, "估算值必须带标记");
  assert.equal(row.context_over, false);
  assert.equal(row.context_window, 1_000_000, "300k 占位值按默认表校正为 1M");
  assert.ok(row.context_used <= row.context_window, "已用不能大于分母");
});

test("超长会话：已用封顶到生效上限，并标超限", () => {
  UsageService.of().__resetUsageCache();
  /* 4,000,012 个非中文 = 1,000,003 token > 1M */
  const root = withWorker(emptyRoot(), [assistantText("a".repeat(4_000_012)), resultNoCtx(300_000)].join("\n"));
  const row = UsageService.of().collectWorkerUsage(root)[0];
  assert.equal(row.context_estimate, true);
  assert.equal(row.context_over, true, "原始估算超过上限");
  assert.equal(row.context_used, 1_000_000, "显示值夹到上限");
  assert.ok(row.context_used <= row.context_window, "绝不允许已用大于分母");
});

test("宿主 contextUsed 优先：有真实数值就不估算；超过上限同样封顶", () => {
  UsageService.of().__resetUsageCache();
  const normal = withWorker(emptyRoot(), [assistantText("a".repeat(400)), resultWithCtx(120_000)].join("\n"));
  const n = UsageService.of().collectWorkerUsage(normal)[0];
  assert.equal(n.context_used, 120_000);
  assert.equal(n.context_estimate, false, "宿主数值不是估算");

  UsageService.of().__resetUsageCache();
  const over = withWorker(emptyRoot(), [resultWithCtx(1_200_000, 300_000)].join("\n"));
  const o = UsageService.of().collectWorkerUsage(over)[0];
  assert.equal(o.context_window, 1_000_000);
  assert.equal(o.context_used, 1_000_000, "宿主数值超过上限也夹到上限");
  assert.equal(o.context_over, true);
  assert.equal(o.context_estimate, false);
});

test("监工链路：估算标记落盘，视图封顶到生效上限并标超限", () => {
  const root = emptyRoot();
  writeFileSync(
    join(root, ".capitalist", "runtime", "supervisor.json"),
    JSON.stringify({heartbeat_ts: Date.now() / 1000, supervisor_context_limit: 1_000_000}),
    "utf8",
  );
  /* 估算 1.2M > 模型窗口 1M；视图必须显示 1M / 1M，而不是 1.2M / 1M。 */
  SupervisorContextService.of().recordSupervisorContext(root, {
    used: 1_200_000,
    window: 300_000,
    model: MODEL,
    estimate: true
  });
  const view = SupervisorContextService.of().buildSupervisorContextView(root);
  assert.equal(view.limit, 1_000_000);
  assert.equal(view.used, 1_000_000);
  assert.equal(view.over, true);
  assert.equal(view.estimate, true);
  assert.ok(view.used <= view.limit);
  assert.equal(view.ratio, 1);

  const hit = SupervisorContextService.of().shouldAutoReload(root);
  assert.equal(hit.hit, true);
  assert.ok(!hit.reason.includes("1200000"), `超限理由也不能写超过分母的数值：${hit.reason}`);
});

test("监工与 worker 共用估算函数：会话记录按同一规则折算", () => {
  const home = mkdtempSync(join(tmpdir(), "capitalist-home-"));
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const dir = join(home, ".codebuddy", "projects", "demo");
    mkdirSync(dir, {recursive: true});
    writeFileSync(
      join(dir, "capitalist-chat-t.jsonl"),
      [
        JSON.stringify({type: "message", role: "user", content: [{type: "input_text", text: "a".repeat(400)}]}),
        JSON.stringify({
          type: "message",
          role: "assistant",
          content: [
            {type: "output_text", text: "中".repeat(300)},
            {type: "function_call", name: "Bash", arguments: '{"command":"ls"}'},
          ],
        }),
      ].join("\n"),
    );
    const estimated = SupervisorContextService.of().estimateSessionContextTokens("capitalist-chat-t");
    /* 400/4 + 300/3 + 工具调用（name "Bash" 4 + arguments 15）/4 ≈ 205 */
    assert.equal(estimated, 205);
    assert.equal(estimated, TextTallyRules.of().estimateTextTokens("a".repeat(400) + "中".repeat(300) + "Bash" + '{"command":"ls"}'));
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevProfile;
  }
});

test("内嵌 base64 图片数据不计入上下文估算", () => {
  const b64 = "A".repeat(40000);
  const imageResult = JSON.stringify([
    {type: "image_url", image_url: {url: `data:image/png;base64,${b64}`}},
  ]);
  const toolLine = JSON.stringify({
    type: "user",
    message: {content: [{type: "tool_result", content: [{type: "text", text: imageResult}]}]},
  });
  UsageService.of().__resetUsageCache();
  const root = withWorker(emptyRoot(), [assistantText("a".repeat(400)), toolLine].join("\n"));
  const row = UsageService.of().collectWorkerUsage(root)[0];
  assert.equal(row.context_over, false, "图片数据不得把估算撑到上限");
  assert.ok(row.context_used < 1000, `估算只含正文与少量前缀，实际：${row.context_used}`);

  const acc = TextTallyRules.of().newTextTally();
  TextTallyRules.of().tallyText(acc, `data:image/png;base64,${b64}尾巴`);
  assert.ok(TextTallyRules.of().estimateContextTokens(acc) < 50, "数据地址本身不折算 token");
});

test("最后一条 assistant 请求的 input_tokens 作为上下文已用，不用消息估算覆盖", () => {
  UsageService.of().__resetUsageCache();
  const usageLine = (id, input, read, out) =>
    JSON.stringify({
      type: "assistant",
      __timestamp: "2026-11-01T00:00:01.000Z",
      message: {
        id,
        role: "assistant",
        model: MODEL,
        content: [{type: "text", text: "收到"}],
        usage: {
          input_tokens: input,
          output_tokens: out,
          cache_read_input_tokens: read,
          cache_creation_input_tokens: 0,
        },
      },
    });
  const root = withWorker(
    emptyRoot(),
    [
      usageLine("m-1", 29_865, 512, 222),
      usageLine("m-2", 234_651, 234_240, 186),
      // 流式收尾分片里的 0 值不得覆盖前一条真实请求的数值。
      usageLine("m-2", 0, 0, 0),
      resultNoCtx(300_000),
    ].join("\n"),
  );
  const row = UsageService.of().collectWorkerUsage(root)[0];
  assert.equal(row.context_used, 234_651, "取最后一次请求的输入 token 总量（已含缓存命中）");
  assert.equal(row.context_estimate, false, "请求真实值不是估算");
  assert.equal(row.context_over, false);
  assert.equal(row.context_window, 1_000_000);
});

test("最后一条 assistant 请求超过上限时同样封顶并标记超限", () => {
  UsageService.of().__resetUsageCache();
  const line = JSON.stringify({
    type: "assistant",
    __timestamp: "2026-11-01T00:00:01.000Z",
    message: {
      id: "m-over",
      role: "assistant",
      model: MODEL,
      content: [{type: "text", text: "ok"}],
      usage: {input_tokens: 1_200_000, output_tokens: 10, cache_read_input_tokens: 1_190_000, cache_creation_input_tokens: 0},
    },
  });
  const root = withWorker(emptyRoot(), [line, resultNoCtx(300_000)].join("\n"));
  const row = UsageService.of().collectWorkerUsage(root)[0];
  assert.equal(row.context_used, 1_000_000);
  assert.equal(row.context_over, true);
  assert.equal(row.context_estimate, false);
});
