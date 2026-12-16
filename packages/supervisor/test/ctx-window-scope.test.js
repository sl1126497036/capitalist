/**
 * 上下文窗口作用域：监工、默认值与任务分别取值。
 *
 * 回归现象一是监工窗口弹窗显示最近一个工作进程的模型，并按该模型的未知窗口拒绝设置；
 * 二是窗口设置曾按易失的工作进程 id 保存，换代或重派后的新进程读不回，现统一按任务基名存储。
 */

const test = require("node:test");
const assert = require("node:assert");
const {appendFileSync, mkdirSync, mkdtempSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {dirname, join} = require("node:path");

const {SettingsService} = require("../dist/service/board/view/SettingsService.js");
const {Limits} = require("../dist/model/guard/Limits.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ctx-scope-"));
  RootInitModel.of().createTaskRoot({target: "上下文作用域", policySpec: "minimal", root, supervisor: false});
  mkdirSync(join(root, ".capitalist", "runtime"), {recursive: true});
  writeFileSync(
    join(root, ".capitalist", "runtime", "supervisor.json"),
    JSON.stringify({host: "codebuddy", supervisor_model: ""}),
  );
  return root;
}

function addWorkerWithModel(root, workerId, model, contextWindow, dispatchId = "1-1") {
  const logPath = WorkersModel.of().workerLogPath(root, workerId);
  mkdirSync(dirname(logPath), {recursive: true});
  const result = {
    type: "result",
    usage: {input_tokens: 10, output_tokens: 5},
    modelUsage: {
      [model]: {
        inputTokens: 10,
        outputTokens: 5,
        contextWindow,
      },
    },
    _meta: {},
    __timestamp: new Date().toISOString(),
  };
  appendFileSync(logPath, `${JSON.stringify(result)}\n`);

  const now = new Date().toISOString();
  WorkersModel.of().registerWorker(root, {
    id: workerId,
    host: "codebuddy",
    pid: 0,
    session: workerId,
    dispatch: dispatchId,
    shard: "",
    started_at: now,
    heartbeat_at: now,
    heartbeat_ts: Date.now(),
    status: "exited",
    log: logPath,
    model,
    exit_code: 0,
  });
}

test("监工窗口使用监工模型，不回落到最近的工作进程模型", () => {
  const root = sandbox();
  addWorkerWithModel(root, "1-P1", "hy4flash-free", 960000);

  const view = SettingsService.of().ctxWindowView(root, "supervisor");
  assert.equal(view.model, "deepseek-v4.1-flash");
  assert.equal(view.real, 1_000_000);

  const saved = SettingsService.of().setCtxWindow(root, {
    scope: "supervisor",
    window: 1_000_000,
  });
  assert.equal(saved.ok, true);
  assert.equal(Limits.of().readCtxWindowChosen(root, "supervisor"), 1_000_000);
  assert.equal(Limits.of().readCtxWindowChosen(root, "capitalist-1"), null);
});

test("工作进程窗口按所属任务归并保存，换代或重派后的新进程沿用", () => {
  const root = sandbox();
  addWorkerWithModel(root, "2-P1", "hy4flash-free", 960000, "2-1");

  const view = SettingsService.of().ctxWindowView(root, "2-P1");
  assert.equal(view.scope, "capitalist-2");
  assert.equal(view.model, "hy4flash-free");
  assert.equal(view.real, 960000);

  assert.throws(
    () => SettingsService.of().setCtxWindow(root, {scope: "2-P1", window: 1_000_000}),
    (error) => error.code === "rule_rejected" && /960k/.test(error.message),
  );

  const saved = SettingsService.of().setCtxWindow(root, {scope: "2-P1", window: 600_000});
  assert.equal(saved.ok, true);
  assert.equal(saved.scope, "capitalist-2");
  assert.equal(Limits.of().readCtxWindowChosen(root, "capitalist-2"), 600_000);
  // 不再以易失的工作进程 id 作为存储键。
  assert.equal(Limits.of().readCtxWindowChosen(root, "2-P1"), null);
  assert.equal(Limits.of().readCtxWindowChosen(root, "supervisor"), null);

  // 换代或重派产生新进程 id 与新派发序，但任务号仍是 2，设置与模型校验沿同一基名读取。
  addWorkerWithModel(root, "2-P2", "hy4flash-free", 960000, "2-2");
  const after = SettingsService.of().ctxWindowView(root, "2-P2");
  assert.equal(after.scope, "capitalist-2");
  assert.equal(after.chosen, 600_000);
  assert.equal(after.model, "hy4flash-free");
});

test("default 是多模型共用回退值，不按某个工作进程模型拒绝", () => {
  const root = sandbox();
  addWorkerWithModel(root, "3-P1", "hy4flash-free", 960000);

  const view = SettingsService.of().ctxWindowView(root, "default");
  assert.equal(view.model, "");

  const saved = SettingsService.of().setCtxWindow(root, {scope: "default", window: 1_000_000});
  assert.equal(saved.ok, true);
  assert.equal(Limits.of().readCtxWindowChosen(root, "default"), 1_000_000);
});
