/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * hook 端口：业务取值由组装根传入，适配层只声明形状。
 *
 * 用真实的本机边界判定（minimal 守卫）验证端口确实被用于判定，
 * 且端口是每次调用传入的参数，不落地成模块级状态。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync, mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {HookDispatchGateway} = require("../dist/adapter/agent/HookDispatchGateway.js");
const {DeliverGateway} = require("../dist/adapter/agent/DeliverGateway.js");
const {AgentRegistry} = require("../dist/adapter/agent/AgentRegistry.js");
/* 用结构化拒绝的宿主：拦截理由在 stdout，放行时无输出，便于对照。 */
const hook = AgentRegistry.of().byId("claude-code").hook;

/** 建沙箱：任务根标记与“监工在线”记录都必须有，动作类事件才会被接管。 */
function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-ports-"));
  RootInitModel.of().createTaskRoot({target: "端口测试", policySpec: "minimal", root: base});
  mkdirSync(join(base, ".capitalist", ".root"), {recursive: true});
  JsonFileUtils.of().writeJson(join(base, ".capitalist", "runtime", "supervisor.json"), {
    status: "running",
    pid: process.pid,
    tick_sec: 5,
    heartbeat_ts: Date.now() / 1000,
  });
  return base;
}

/** 任务根之外的技能目录：只有端口放行它，判定结果才可能不同。 */
function outsideSkillDir() {
  const dir = join(mkdtempSync(join(tmpdir(), "capitalist-skill-")), "skills");
  mkdirSync(dir, {recursive: true});
  return dir;
}

function readEvent(root, filePath) {
  return {
    point: "on_action",
    native: "PreToolUse",
    sessionId: "sess-ports",
    cwd: root,
    tool: "Read",
    toolInput: {file_path: filePath},
    transcript: "",
    prompt: "",
  };
}

function withWorker(fn) {
  const saved = process.env.CAPITALIST_WORKER_ID;
  const savedDispatch = process.env.CAPITALIST_DISPATCH_ID;
  process.env.CAPITALIST_WORKER_ID = "W-ports";
  delete process.env.CAPITALIST_DISPATCH_ID;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CAPITALIST_WORKER_ID;
    else process.env.CAPITALIST_WORKER_ID = saved;
    if (savedDispatch !== undefined) process.env.CAPITALIST_DISPATCH_ID = savedDispatch;
  }
}

test("U1 端口生效：skillRoots 放行的目录按资料读取处理", () => {
  const root = sandbox();
  const skills = outsideSkillDir();
  const file = join(skills, "SKILL.md");

  withWorker(() => {
    const r = HookDispatchGateway.of().dispatch(hook, readEvent(root, file), {
      skillRoots: () => ({skills: [skills], cache: []}),
    });
    assert.equal(r.code, 0, "放行的读取不应被阻断");
    assert.ok(!r.stdout, "放行不输出结构化拒绝");
  });
});

test("U2 对照：同一事件、端口返回空数组时被拦", () => {
  const root = sandbox();
  const skills = outsideSkillDir();
  const file = join(skills, "SKILL.md");

  withWorker(() => {
    const r = HookDispatchGateway.of().dispatch(hook, readEvent(root, file), {
      skillRoots: () => ({skills: [], cache: []}),
    });
    assert.ok(r.stdout, "任务根之外的读取没有白名单时要拦");
    assert.ok(String(r.stdout).includes("任务根与允许范围之外"), `拦截文案要说明越界：${r.stdout}`);
  });
});

test("U3 端口跨调用隔离：两次 dispatch 各用各的端口", () => {
  const root = sandbox();
  const skills = outsideSkillDir();
  const file = join(skills, "SKILL.md");

  withWorker(() => {
    const allow = HookDispatchGateway.of().dispatch(hook, readEvent(root, file), {
      skillRoots: () => ({skills: [skills], cache: []}),
    });
    const deny = HookDispatchGateway.of().dispatch(hook, readEvent(root, file), {
      skillRoots: () => ({skills: [], cache: []}),
    });
    assert.equal(allow.code, 0);
    assert.ok(!allow.stdout, "第一次按放行端口判定，不拦截");
    assert.ok(deny.stdout, "第二次按空端口判定，要拦截");
  });
});

test("U4 workerId：缺失 / 空白 / 正常三态", () => {
  const saved = process.env.CAPITALIST_WORKER_ID;
  try {
    delete process.env.CAPITALIST_WORKER_ID;
    assert.equal(DeliverGateway.of().workerId(), "", "未设置时为空串");

    process.env.CAPITALIST_WORKER_ID = "   ";
    assert.equal(DeliverGateway.of().workerId(), "   ", "原样返回，空白值不归一（语义与既有实现一致）");

    process.env.CAPITALIST_WORKER_ID = "W-1";
    assert.equal(DeliverGateway.of().workerId(), "W-1", "正常值原样返回");
  } finally {
    if (saved === undefined) delete process.env.CAPITALIST_WORKER_ID;
    else process.env.CAPITALIST_WORKER_ID = saved;
  }
});
