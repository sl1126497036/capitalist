const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {LIMITS} = require("../dist/service/context/SupervisorContextService.js");
const {SupervisorContextService} = require("../dist/service/context/SupervisorContextService.js");
const {ReloadPathsModel} = require("../dist/model/context/ReloadPathsModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

function sandbox(capitalist) {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ctxlimit-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  /* loadSupervisor 仅认带 heartbeat_ts 的记录；缺少整份配置时会被视为不存在。 */
  if (capitalist) {
    writeFileSync(
      join(root, ".capitalist", "runtime", "supervisor.json"),
      JSON.stringify({heartbeat_ts: Date.now() / 1000, ...capitalist}),
      "utf8",
    );
  }
  return root;
}

test("生效上限取 min(配置, 模型窗口)", () => {
  assert.equal(SupervisorContextService.of().effectiveSupervisorContextLimit(1_000_000, 300_000), 300_000, "模型更小时取模型");
  assert.equal(SupervisorContextService.of().effectiveSupervisorContextLimit(1_000_000, 2_000_000), 1_000_000, "模型更大时取配置");
  assert.equal(SupervisorContextService.of().effectiveSupervisorContextLimit(1_000_000, 0), 1_000_000, "模型未上报时按配置");
  assert.equal(SupervisorContextService.of().effectiveSupervisorContextLimit(0, 2_000_000), 2_000_000, "未配置时按模型");
  assert.equal(SupervisorContextService.of().effectiveSupervisorContextLimit(0, 0), 0, "两侧均无上报即无上限，不臆造数值");
});

test("看板视图：已用与生效上限同源，缺失字段为 null", () => {
  const root = sandbox({supervisor_context_limit: 1_000_000});

  // 没有读数
  const empty = SupervisorContextService.of().buildSupervisorContextView(root);
  assert.equal(empty.used, null);
  assert.equal(empty.limit, 1_000_000, "未上报模型窗口时，配置值为唯一依据");
  assert.equal(empty.source, "none");
  assert.match(empty.reason, /尚未与监工对话过/);

  // 模型 300K、配置 1M -> 显示 300K
  SupervisorContextService.of().recordSupervisorContext(root, {used: 135_000, window: 300_000, model: "model-a"});
  const small = SupervisorContextService.of().buildSupervisorContextView(root);
  assert.equal(small.used, 135_000);
  assert.equal(small.window, 300_000);
  assert.equal(small.config_limit, 1_000_000);
  assert.equal(small.limit, 300_000, "模型只有 300K 时不能显示 1M");
  assert.ok(Math.abs(small.ratio - 135000 / 300000) < 1e-9);
  assert.equal(small.threshold, LIMITS.capitalistCtxReloadRatio);

  // 同一根换一个更大的模型：配置 1M 仍然封顶
  SupervisorContextService.of().recordSupervisorContext(root, {used: 135_000, window: 2_000_000, model: "model-b"});
  const big = SupervisorContextService.of().buildSupervisorContextView(root);
  assert.equal(big.limit, 1_000_000, "模型支持 2M 时仍按配置 1M");
});

test("超限判定所用分母与面板显示的生效上限一致", () => {
  const root = sandbox({supervisor_context_limit: 1_000_000});
  SupervisorContextService.of().recordSupervisorContext(root, {used: 260_000, window: 300_000, model: "model-a"});
  assert.equal(SupervisorContextService.of().buildSupervisorContextView(root).limit, 300_000);
  const hit = SupervisorContextService.of().shouldAutoReload(root);
  assert.equal(hit.hit, true, "260k / 300k = 86.7%，应触发");
  assert.ok(hit.reason.includes("300000"));

  // 同样的已用量，模型 2M -> 生效上限 1M，占比 26%，不触发
  SupervisorContextService.of().recordSupervisorContext(root, {used: 260_000, window: 2_000_000, model: "model-b"});
  const miss = SupervisorContextService.of().shouldAutoReload(root);
  assert.equal(miss.hit, false);
  assert.ok(miss.reason.includes("1000000"));
});

test("重载换代后旧数值不再触发，也不会显示成当前占用", () => {
  const root = sandbox({supervisor_context_limit: 300_000});
  SupervisorContextService.of().recordSupervisorContext(root, {used: 280_000, window: 300_000, model: "model-a"});
  assert.equal(SupervisorContextService.of().shouldAutoReload(root).hit, true);

  // 模拟 beginReload：会话代次 +1（gen 0 -> 1），旧读数仍残留在文件中
  mkdirSync(join(root, ".capitalist", "reload"), {recursive: true});
  writeFileSync(
    join(root, ".capitalist", "reload", "session.json"),
    JSON.stringify({gen: 1, session_id: "capitalist-chat-r1", at: new Date().toISOString(), brief_chars: 0}),
    "utf8",
  );
  JsonFileUtils.of().forgetJson(ReloadPathsModel.of().sessionPath(root)); // 直写后失效读缓存
  const after = SupervisorContextService.of().shouldAutoReload(root);
  assert.equal(after.hit, false, "旧代次的数值不能触发第二次压缩");
  assert.match(after.reason, /第 0 代/);

  const view = SupervisorContextService.of().buildSupervisorContextView(root);
  assert.equal(view.used, null, "换代后旧数值不应再显示成当前占用");
  assert.match(view.reason, /刚优化过/);
});
