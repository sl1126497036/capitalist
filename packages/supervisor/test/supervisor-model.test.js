/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 监工模型：对话层与派单执行层共用一个模型，且与看板显示同源。
 *
 * 此处仅验取值与显示，不发起模型调用。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync, mkdtempSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {SupervisorModelService} = require("../dist/service/judge/SupervisorModelService.js");

function root(cfg) {
  const dir = mkdtempSync(join(tmpdir(), "capitalist-supmodel-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(dir, ".capitalist", _d), {recursive: true});
  if (cfg) writeFileSync(join(dir, ".capitalist", "runtime", "supervisor.json"), JSON.stringify(cfg));
  return dir;
}

test("显式选定的监工模型：解析值与显示值均使用该模型", () => {
  const dir = root({host: "codebuddy", supervisor_model: "glm-5.3-flash"});
  assert.strictEqual(SupervisorModelService.of().supervisorModelOf(dir), "glm-5.3-flash");
  assert.strictEqual(SupervisorModelService.of().supervisorModelEffective(dir), "glm-5.3-flash");
});

test("未显式选定：显示并实际使用平台默认模型，不留“宿主默认”这种含糊说法", () => {
  const dir = root({host: "codebuddy", supervisor_model: ""});
  assert.strictEqual(SupervisorModelService.of().supervisorModelOf(dir), "deepseek-v4.1-flash");
  assert.strictEqual(SupervisorModelService.of().supervisorModelEffective(dir), "deepseek-v4.1-flash");
});

test("监工未运行时也能读到配置：不因缺心跳字段退回未配置", () => {
  /* 只有配置字段、没有 heartbeat_ts 这类运行字段。 */
  const dir = root({host: "codebuddy", supervisor_model: "glm-5.3-flash"});
  assert.strictEqual(SupervisorModelService.of().supervisorModelOf(dir), "glm-5.3-flash");
});

test("没有模型策略的宿主：不编造模型名", () => {
  const dir = root({host: "claude", supervisor_model: ""});
  assert.strictEqual(SupervisorModelService.of().supervisorModelOf(dir), undefined);
  assert.strictEqual(SupervisorModelService.of().supervisorModelEffective(dir), "");
});

test("看板监工结构带出实际监工模型，供面板显示", () => {
  const dir = root({host: "codebuddy", supervisor_model: ""});
  const {ViewsService} = require("../dist/service/board/view/ViewsService.js");
  const sup = ViewsService.of().buildSupervisorStatus(dir);
  assert.strictEqual(sup.supervisor_model, "");
  assert.strictEqual(
    sup.supervisor_model_effective,
    "deepseek-v4.1-flash",
    "显式值为空时，面板要能拿到实际模型名，而不是回落到派单模型",
  );
});
