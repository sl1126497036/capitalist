/**
 * 对话通道快照：固化 `askModel` / `askModelStream` 的结果口径。
 *
 * 判据只看调用方取得的结果（ok / text / 上下文读数 / 增量序列 / 参数装配），
 * 不看内部实现；诊断文件路径属运行期可变值，断言时归一成 `<diag>`。
 * 替身 CLI 按 `FAKE_MODE` 造出各类结局：正常、静默、带诊断失败、正文拒绝、协议拒绝、半行分片。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, readFileSync, rmSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {ChatAskService} = require("../dist/service/channel/ChatAskService.js");
const GOLDEN = JSON.parse(readFileSync(join(__dirname, "fixtures", "llm-channel.golden.json"), "utf8"));

/** 替身 CLI：按 FAKE_MODE 输出各类结局，写入 argv 供装配断言。 */
function fakeCli(dir) {
  const file = join(dir, "fake-chat-cli.cjs");
  writeFileSync(
    file,
    [
      'const { writeFileSync } = require("node:fs");',
      "const mode = process.env.FAKE_MODE || 'ok';",
      'if (process.env.DIAG_ARGV_FILE) writeFileSync(process.env.DIAG_ARGV_FILE, JSON.stringify(process.argv.slice(2)), "utf8");',
      'const line = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'const assistant = { type: "assistant", message: { model: "deepseek-v4.1-flash", usage: { input_tokens: 1200 } } };',
      'const toolStart = { type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "Bash" } } };',
      'const thinking = { type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "先看一眼" } } };',
      'const textA = { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "好的，" } } };',
      'const textB = { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "我来处理" } } };',
      'const usage = { type: "result", _meta: { "claude-code/contextUsed": 42000 }, modelUsage: { "glm-5.3-flash": { contextWindow: 200000 } } };',
      'const refusedRate = { type: "result", errors_info: [{ category: "rate_limit", message: "429 Too Many Requests" }] };',
      'const refusedQuota = { type: "result", errors_info: [{ status: 402, message: "insufficient quota" }] };',
      "switch (mode) {",
      "  case 'ok': process.stdout.write('替身回复\\n'); break;",
      "  case 'silent': break;",
      "  case 'diag': process.stderr.write('fatal: boom\\n'); process.exitCode = 3; break;",
      "  case 'quota': process.stdout.write('429 Too Many Requests: quota exceeded, 请充值后再试\\n'); break;",
      "  case 'stream': [assistant, toolStart, thinking, textA, textB, usage].forEach(line); break;",
      "  case 'streamFault': [assistant, textA, refusedRate].forEach(line); break;",
      "  case 'streamQuota': [assistant, textA, refusedQuota].forEach(line); break;",
      "  case 'streamEmpty': break;",
      "  case 'streamSplit': {",
      "    const raw = [assistant, textA, textB, usage].map((o) => JSON.stringify(o) + '\\n').join('');",
      "    const cut = Math.floor(raw.length / 2);",
      "    process.stdout.write(raw.slice(0, cut));",
      "    setTimeout(() => process.stdout.write(raw.slice(cut)), 30);",
      "    break;",
      "  }",
      "  default: process.stdout.write('未知模式\\n');",
      "}",
    ].join("\n"),
    "utf8",
  );
  return file;
}

/** 临时替换环境变量，退出时逐项还原。 */
async function withEnv(patch, fn) {
  const saved = {};
  for (const key of Object.keys(patch)) {
    saved[key] = process.env[key];
    if (patch[key] === undefined) delete process.env[key];
    else process.env[key] = patch[key];
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

/** 诊断路径与端口是运行期可变值，逐字对照前先归一。 */
function normText(text) {
  return String(text ?? "").replace(/；诊断信息见 .*capitalist-chat-diag\.log$/, "；诊断信息见 <diag>");
}

/** 参数里的端口由 `nextPort` 动态挑，归一成 `<port>` 后只守开关与顺序。 */
function normArgv(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--port") {
      out.push("--port", "<port>");
      i += 1;
      continue;
    }
    out.push(argv[i]);
  }
  return out;
}

/** 一次调用的可对照结果：成功与否、正文、增量序列、上下文读数。 */
function projectResult(r, deltas) {
  return {
    ok: r.ok,
    text: normText(r.text),
    ...(r.aborted ? {aborted: true} : {}),
    ...(r.context_used !== undefined ? {context_used: r.context_used} : {}),
    ...(r.context_window !== undefined ? {context_window: r.context_window} : {}),
    ...(r.context_model ? {context_model: r.context_model} : {}),
    ...(deltas ? {deltas} : {}),
  };
}

async function runOnce(mode, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "capitalist-llm-channel-"));
  const argvFile = join(dir, "argv.json");
  try {
    return await withEnv(
      {CAPITALIST_WORKER_BIN: fakeCli(dir), FAKE_MODE: mode, DIAG_ARGV_FILE: argvFile},
      async () => {
        const deltas = [];
        const r =
          opts.stream === false
            ? await ChatAskService.of().askModel({prompt: "照做", cwd: dir, host: "codebuddy"})
            : await ChatAskService.of().askModelStream({
              prompt: "照做",
              cwd: dir,
              host: "codebuddy",
              onDelta: (d) => deltas.push(d)
            });
        return {
          result: projectResult(r, opts.stream === false ? null : deltas),
          argv: normArgv(JSON.parse(readFileSync(argvFile, "utf8"))),
        };
      },
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

/** 一次性的场景表：模式 + 是否使用流式 + 是否对照参数装配。 */
const SCENARIOS = [
  ["once-ok", "ok", {stream: false}],
  ["once-silent", "silent", {stream: false}],
  ["once-diag", "diag", {stream: false}],
  ["once-quota", "quota", {stream: false}],
  ["stream-ok", "stream", {}],
  ["stream-fault", "streamFault", {}],
  ["stream-quota", "streamQuota", {}],
  ["stream-empty", "streamEmpty", {}],
  ["stream-split", "streamSplit", {}],
];

for (const [key, mode, opts] of SCENARIOS) {
  test(`对话通道：${key} 的结果与 golden 一致`, async () => {
    const actual = await runOnce(mode, opts);
    assert.deepEqual(actual.result, GOLDEN[key], "结果逐字一致");
    /* 参数装配只在一次性通道上守一遍，流式版共用同一套装配。 */
    if (key === "once-ok") assert.deepEqual(actual.argv, GOLDEN.onceArgv, "参数装配逐字一致");
  });
}

test("对话通道：已被抢占的信号不发起模型调用", async () => {
  const ctl = new AbortController();
  ctl.abort();
  const deltas = [];
  const r = await ChatAskService.of().askModelStream({
    prompt: "不会发出",
    signal: ctl.signal,
    onDelta: (d) => deltas.push(d)
  });
  assert.deepEqual(projectResult(r, deltas), GOLDEN.preAborted, "直接返回 aborted，不读增量");
});
