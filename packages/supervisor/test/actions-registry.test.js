/**
 * 动作注册表的结构守卫。
 *
 * 固定以下四项：
 *   1. 条目固定 20 条：19 个声明动作 + 1 条兜底，键名集合保持一致；
 *   2. `CAPITALIST_ACTIONS` 的每个声明动作都有条目，键与 `entry.action` 一致；
 *   3. 兜底条目用保留键，不与任何动作名冲突；
 *   4. 分发函数 `applyOneDirective` 不超过 30 行（按物理行、花括号计数）。
 */

const test = require("node:test");
const assert = require("node:assert");
const {readFileSync} = require("node:fs");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {ACTION_REGISTRY, ACTION_COUNT, UNKNOWN_ACTION} = require(join(
  PKG,
  "dist/service/loop/actions/ActionTable.js",
));
const {CAPITALIST_ACTIONS} = require("../dist/service/channel/DirectService.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const KEYS = [
  "__unknown__",
  "amend",
  "ask",
  "cancel",
  "concurrency",
  "diagnose",
  "dispatch",
  "fix",
  "instruct",
  "pause",
  "pause-tasks",
  "promote",
  "queue",
  "rebuild",
  "redo",
  "reload",
  "resume",
  "retry",
  "set-next",
  "wake",
];

test("注册表：20 条，键名与注册约定一致", () => {
  assert.equal(ACTION_COUNT, 20);
  assert.equal(ACTION_REGISTRY.size, 20);
  assert.deepEqual([...ACTION_REGISTRY.keys()].sort(), KEYS);
});

test("注册表：声明动作全覆盖，键与 entry.action 一致，run 是函数", () => {
  for (const action of CAPITALIST_ACTIONS) {
    const entry = ACTION_REGISTRY.get(action);
    assert.ok(entry, `声明动作 ${action} 无对应条目`);
    assert.equal(entry.action, action, `${action} 的条目键与 action 不一致`);
    assert.equal(typeof entry.run, "function", `${action} 的 run 不是函数`);
  }
  /* 声明动作 19 个 + 兜底 1 条 = 20，无多余条目。 */
  assert.equal(CAPITALIST_ACTIONS.length + 1, ACTION_COUNT);
});

test("注册表：兜底用保留键，不与任何动作名冲突", () => {
  assert.equal(UNKNOWN_ACTION, "__unknown__");
  assert.ok(!CAPITALIST_ACTIONS.includes(UNKNOWN_ACTION), "保留键与声明动作重名");
  const entry = ACTION_REGISTRY.get(UNKNOWN_ACTION);
  assert.ok(entry, "缺少兜底条目");
  assert.equal(entry.action, UNKNOWN_ACTION);
});

test("注册表：每个动作文件导出的具名处理器即注册表里的 run", () => {
  const files = {
    pause: "PauseAction",
    resume: "ResumeAction",
    wake: "WakeAction",
    "set-next": "SetNextAction",
    cancel: "CancelAction",
    amend: "AmendAction",
    dispatch: "DispatchAction",
    diagnose: "DiagnoseAction",
    fix: "FixAction",
    reload: "ReloadAction",
    concurrency: "ConcurrencyAction",
    queue: "QueueAction",
    rebuild: "RebuildAction",
    promote: "PromoteAction",
    retry: "RetryAction",
    redo: "RedoAction",
    ask: "AskAction",
    instruct: "InstructAction",
    [UNKNOWN_ACTION]: "UnknownAction",
  };
  for (const [action, base] of Object.entries(files)) {
    const mod = require(join(PKG, `dist/service/loop/actions/${base}.js`));
    const handler = Object.values(mod).find((v) => typeof v === "function" && v.entry);
    assert.ok(handler, `${base}.ts 没有导出动作类`);
    const fn = handler.entry.run;
    assert.equal(typeof fn, "function", `${base}.ts 没有导出处理器 run`);
    assert.equal(handler.entry.action, action, `${base}.ts 的 entry.action 应为 ${action}`);
    assert.equal(ACTION_REGISTRY.get(action).run, fn, `${action} 的 run 不是 ${base} 处理器`);
  }
});

test("规则：applyOneDirective 不超过 30 行", () => {
  const text = readFileSync(join(PKG, "src/service/loop/phases/DirectivesPhase.ts"), "utf8");
  const start = text.indexOf("async applyOneDirective(");
  assert.ok(start >= 0, "找不到 applyOneDirective");
  const open = text.indexOf("{", start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > start, "applyOneDirective 花括号不配对");
  const lines = text.slice(start, end + 1).split("\n").length;
  assert.ok(lines <= 30, `applyOneDirective 现有 ${lines} 行，上限 30`);
});
