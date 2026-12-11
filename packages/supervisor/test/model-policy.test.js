/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {ModelPolicyService} = require("../dist/service/judge/ModelPolicyService.js");
const DEFAULT = "deepseek-v4.1-flash";

function rootWith(supervisor) {
  const root = mkdtempSync(join(tmpdir(), "capitalist-model-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  if (supervisor) writeFileSync(join(root, ".capitalist", "runtime", "supervisor.json"), JSON.stringify(supervisor), "utf8");
  return root;
}

test("名字归一化：大小写、空格、下划线统一去除", () => {
  assert.equal(ModelPolicyService.of().normalizeModelName("  DeepSeek-V4.1-Flash "), "deepseek-v4.1-flash");
  assert.equal(ModelPolicyService.of().normalizeModelName("deepseek v4 pro"), "deepseek-v4-pro");
  assert.equal(ModelPolicyService.of().normalizeModelName("MiniMax_M3.1_Flash"), "minimax-m3.1-flash");
});

test("未指定模型：使用平台默认模型，不由宿主自选", () => {
  const r = ModelPolicyService.of().resolveModel({host: "codebuddy"});
  assert.equal(r.model, DEFAULT);
  assert.equal(r.denied, undefined);
  assert.match(r.why, /默认模型/);
});

test("指定了模型：原样透传，宿主不能用时由 model_fallback 链路回退", () => {
  for (const wanted of ["fast-model", "glm-5.3-flash", "GLM-5.3-Flash"]) {
    const r = ModelPolicyService.of().resolveModel({host: "codebuddy", wanted});
    assert.equal(r.model, wanted, `${wanted} 原样透传`);
    assert.equal(r.denied, undefined);
    assert.match(r.why, /按指定使用/);
  }
});

test("指定了合法模型：原样透传", () => {
  const r = ModelPolicyService.of().resolveModel({host: "codebuddy", wanted: "deepseek-v4.1-flash"});
  assert.equal(r.model, "deepseek-v4.1-flash");
  assert.equal(r.denied, undefined);
});

test("没有模型策略的宿主：保持原样，不强行填入默认值", () => {
  assert.equal(ModelPolicyService.of().resolveModel({host: "generic", wanted: ""}).model, undefined);
  assert.equal(ModelPolicyService.of().resolveModel({host: "generic", wanted: "some-model"}).model, "some-model");
});

test("配置能改默认模型", () => {
  const root = rootWith({default_model: "deepseek-v4.1-flash"});
  assert.equal(ModelPolicyService.of().resolveModel({root, host: "codebuddy"}).model, "deepseek-v4.1-flash");
  assert.match(ModelPolicyService.of().resolveModel({root, host: "codebuddy"}).why, /配置覆盖/);
});

test("配置能追加禁用名单（并集，不能删减）", () => {
  const root = rootWith({model_denylist: ["some-new-model"]});
  /* 追加项被拦下 */
  assert.equal(ModelPolicyService.of().resolveModel({
    root,
    host: "codebuddy",
    wanted: "some-new-model"
  }).denied, "some-new-model");
  /* 平台内置名单已空，指定模型原样透传 */
  const plain = ModelPolicyService.of().resolveModel({host: "codebuddy", wanted: "glm-5.3-flash"});
  assert.equal(plain.model, "glm-5.3-flash");
  assert.equal(plain.denied, undefined);
});

test("平台声明的默认模型不在禁用名单里（否则会被自身规则拦截）", () => {
  const rules = ModelPolicyService.of().modelRulesOf(undefined, "codebuddy");
  assert.ok(rules);
  assert.ok(!rules.deny.includes(ModelPolicyService.of().normalizeModelName(rules.def)), "默认模型被自身禁用会导致每次调用均触发回退");
});

test("从日志中识别实际用过的模型（用于核对是否回退）", () => {
  const log = [
    '{"type":"assistant","message":{"model":"deepseek-v4.1-flash"}}',
    '{"type":"assistant","message":{"model":"glm-5.3-flash"}}',
    '{"type":"assistant","message":{"model":"deepseek-v4.1-flash"}}',
  ].join("\n");
  assert.deepEqual(ModelPolicyService.of().modelsInLog(log), ["deepseek-v4.1-flash", "glm-5.3-flash"], "去重且保持顺序");
  /* 平台名单为空时不误报；配置名单追加后照常过滤 */
  assert.deepEqual(ModelPolicyService.of().deniedModelsUsed(undefined, "codebuddy", log), []);
  const rooted = rootWith({model_denylist: ["glm-5.3-flash"]});
  assert.deepEqual(ModelPolicyService.of().deniedModelsUsed(rooted, "codebuddy", log), ["glm-5.3-flash"]);
  /* 干净日志不该误报 */
  assert.deepEqual(ModelPolicyService.of().deniedModelsUsed(undefined, "codebuddy", '{"model":"deepseek-v4.1-flash"}'), []);
});
