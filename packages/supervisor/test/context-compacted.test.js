const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");
const {pathToFileURL} = require("node:url");

const PKG = resolve(__dirname, "..");
const {LIMITS} = require("../dist/service/context/SupervisorContextService.js");
const {SupervisorContextService} = require("../dist/service/context/SupervisorContextService.js");
const {SupervisorLogService} = require("../dist/service/board/message/SupervisorLogService.js");
const {PolicyModel} = require("../dist/model/policy/PolicyModel.js");
const {TermsService} = require("../dist/service/context/TermsService.js");
const {ActivityService} = require("../dist/service/worker/ActivityService.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-compact-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  writeFileSync(
    join(root, ".capitalist", "runtime", "supervisor.json"),
    JSON.stringify({heartbeat_ts: Date.now() / 1000, supervisor_context_limit: 1_000_000}),
    "utf8",
  );
  return root;
}

function eventsOf(root) {
  const file = join(root, ".capitalist", "ledger", "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

function compactedEvents(root) {
  return eventsOf(root).filter((e) => (e.event ?? e.kind) === "context_compacted");
}

function setSessionGen(root, gen, sessionId) {
  mkdirSync(join(root, ".capitalist", "reload"), {recursive: true});
  writeFileSync(
    join(root, ".capitalist", "reload", "session.json"),
    JSON.stringify({gen, session_id: sessionId, at: new Date().toISOString(), brief_chars: 0}),
    "utf8",
  );
}

test("骤降判定：用量恰好减半才算，略高于一半不算", () => {
  assert.equal(LIMITS.ctxCompactDropRatio, 0.5);
  assert.equal(SupervisorContextService.of().ctxDropIsCompaction(200_000, 100_000), true, "刚好 50% 是压缩");
  assert.equal(SupervisorContextService.of().ctxDropIsCompaction(200_000, 100_001), false, "仅下降 49.9995% 不计入");
  assert.equal(SupervisorContextService.of().ctxDropIsCompaction(200_000, 190_000), false, "正常波动不算");
  assert.equal(SupervisorContextService.of().ctxDropIsCompaction(200_000, 0), false, "降至 0 不构成数值，不能当作压缩");
  assert.equal(SupervisorContextService.of().ctxDropIsCompaction(0, 0), false);
  assert.equal(SupervisorContextService.of().ctxDropIsCompaction(null, 100_000), false);
  assert.equal(SupervisorContextService.of().ctxDropIsCompaction(200_000, null), false);
});

test("同代同规则骤降 -> 一条 inferred 事件，字段齐全", () => {
  const root = sandbox();
  SupervisorContextService.of().recordSupervisorContext(root, {used: 240_000, window: 600_000, model: "model-a"});
  SupervisorContextService.of().recordSupervisorContext(root, {used: 120_000, window: 600_000, model: "model-a"});

  const hits = compactedEvents(root);
  assert.equal(hits.length, 1, `应记录一条压缩事件，实际 ${hits.length} 条`);
  const e = hits[0];
  assert.equal(e.kind, "context_compacted", "kind 与 event 双写");
  assert.equal(e.event, "context_compacted");
  assert.equal(e.scope, "capitalist");
  assert.match(e.session, /^capitalist-chat-w[0-9a-f]{8}$/, "未重载过时是本工作区的基线会话");
  assert.equal(e.before_used, 240_000);
  assert.equal(e.after_used, 120_000);
  assert.equal(e.limit, 600_000, "生效上限 = min(配置 1M, 数值窗口 600k)");
  assert.equal(e.source, "inferred", "推断必须与重载区分");
  assert.ok(e.at, "事件自带时刻");

  /* 用量再次小幅下降后为 100k，高于 60k 阈值，不构成减半，不重复记录事件。 */
  SupervisorContextService.of().recordSupervisorContext(root, {used: 100_000, window: 600_000, model: "model-a"});
  assert.equal(compactedEvents(root).length, 1, "未腰斩的下降不记第二条");
});

test("换代不推断：重载换会话由 reload 来源负责", () => {
  const root = sandbox();
  SupervisorContextService.of().recordSupervisorContext(root, {used: 300_000, window: 600_000, model: "model-a"});
  setSessionGen(root, 1, "capitalist-chat-r1");
  SupervisorContextService.of().recordSupervisorContext(root, {used: 40_000, window: 600_000, model: "model-a"});
  assert.equal(compactedEvents(root).length, 0, "新会话第一次数值不能与旧会话比较");
});

test("数值规则切换不推断：估算值换真实数值不是压缩", () => {
  const root = sandbox();
  SupervisorContextService.of().recordSupervisorContext(root, {
    used: 400_000,
    window: 600_000,
    model: "model-a",
    estimate: true
  });
  SupervisorContextService.of().recordSupervisorContext(root, {
    used: 80_000,
    window: 600_000,
    model: "model-a",
    estimate: false
  });
  assert.equal(compactedEvents(root).length, 0, "估算与真实数值互换只说明规则变了");
});

function reloadSandbox() {
  const root = sandbox();
  const contractPath = join(root, "demo.contract.json");
  writeFileSync(
    contractPath,
    JSON.stringify({
      name: "demo",
      domain: "test",
      context: "工作根 D:/demo。只改 src/ 下的文件。",
      stages: [{id: "S1", name: "实施", next: "继续实施", parallel: [{id: "a", title: "甲片", action: "改 a"}]}],
      redlines: [],
    }),
    "utf8",
  );
  writeFileSync(
    join(root, ".capitalist", "runtime", "state.json"),
    JSON.stringify({
      version: 2,
      target: "演示任务",
      contract: "demo",
      policy_path: contractPath,
      stage: "S1",
      next_action: "继续实施",
      created_at: new Date().toISOString(),
      retry_resets: {"*": ""},
    }),
    "utf8",
  );
  return {root, contract: PolicyModel.of().loadPolicy(contractPath)};
}

test("重载 -> reload 来源的压缩事件，进入监工流并显示“已压缩”", async () => {
  const {root, contract} = reloadSandbox();
  SupervisorContextService.of().recordSupervisorContext(root, {used: 520_000, window: 600_000, model: "model-a"});

  const summary = await SupervisorContextService.of().beginReload(root, contract, {
    holdSec: 0,
    trigger: "context_overflow",
    compress: true,
    out: () => {
    }
  });

  const hits = compactedEvents(root);
  assert.equal(hits.length, 1, "一次重载只记一条压缩事件");
  const e = hits[0];
  assert.equal(e.scope, "capitalist");
  assert.equal(e.source, "reload");
  assert.equal(e.before_used, 520_000);
  assert.equal(e.after_used, null, "新会话尚无数值，不得以 0 冒充");
  assert.match(e.session, /^capitalist-chat-w[0-9a-f]{8}$/, "压缩发生在被替换的基线会话上");
  assert.equal(e.next_session, summary.session_id);
  assert.equal(e.limit, 600_000, "生效上限 = min(配置 1M, 数值窗口 600k)");
  assert.ok(e.at);

  /* 卡片标签与正文：标签来自 terms.ts 的同一张表，正文说明来源是重载。 */
  assert.equal(TermsService.of().zhEvent("context_compacted"), "已压缩");
  const log = SupervisorLogService.of().buildSupervisorLog(root, {limit: 50, hours: 1});
  const card = log.messages.find((m) => m.event === "context_compacted");
  assert.ok(card, "压缩卡片必须进入监工流");
  assert.equal(card.tier, "main", "压缩是会话层事实，不收进过程日志");
  assert.match(card.text, /监工对话上下文已压缩/);
  assert.match(card.text, /520k token -> 新会话/);
  assert.match(card.text, /来源：上下文重载/);
  assert.doesNotMatch(card.text, /推断/, "重载是事实，不能写成推断");
});

test("推断事件进监工流：正文标明“数值骤降推断，不是宿主事件”", () => {
  const root = sandbox();
  SupervisorContextService.of().recordSupervisorContext(root, {used: 240_000, window: 600_000, model: "model-a"});
  SupervisorContextService.of().recordSupervisorContext(root, {used: 90_000, window: 600_000, model: "model-a"});

  const log = SupervisorLogService.of().buildSupervisorLog(root, {limit: 50, hours: 1});
  const card = log.messages.find((m) => m.event === "context_compacted");
  assert.ok(card, "推断出来的压缩同样显示");
  assert.match(card.text, /240k -> 90k token/);
  assert.match(card.text, /数值骤降推断，不是宿主事件/, "推断不能被写成已确认的事实");
});

test("状态气泡：重载中 compacting -> “压缩中”，结束后按动作出词", async () => {
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({reloading: true}), {
    kind: "compacting",
    action: "reload"
  });
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({reloading: true, action: "chat"}), {
    kind: "compacting",
    action: "reload",
  }, "重载是此刻的真实动作，优先于对话/调度");
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({action: "chat"}), {kind: "reply", action: "chat"});
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({action: "dispatch"}), {
    kind: "dispatch",
    action: "dispatch",
  });
  assert.deepStrictEqual(
    ActivityService.of().supervisorActivityOf({pendingDirectives: ["dispatch", "dispatch"]}),
    {kind: "dispatch", action: "dispatch"},
    "待执行指令里有派单动作时按派单显示",
  );
  assert.deepStrictEqual(
    ActivityService.of().supervisorActivityOf({pendingDirectives: ["pause"]}),
    {kind: "scheduling", action: ""},
    "只有暂停、唤醒这类调度动作时按调度显示",
  );
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({hasPendingReceipt: true}), {
    kind: "analyze",
    action: "triage",
  }, "有申报待答时监工在做判定，按分析显示");
  assert.deepStrictEqual(
    ActivityService.of().supervisorActivityOf({}),
    {kind: "idle", action: ""},
    "没有动作时是空闲，界面按是否还有未完成任务决定显示不显示",
  );

  /* 界面语言取自运行环境：Node 22 起 `navigator.language` 为 en-US，不显式设中文会让这张表返回英文。
     直接改 `lang`：`setLang` 末尾要写 `<html lang>`，测试环境没有 document。 */
  const i18n = await import(pathToFileURL(join(PKG, "web/src/lib/i18n.js")).href);
  i18n.lang.value = "zh";

  const doing = await import(pathToFileURL(join(PKG, "web/src/lib/doing.js")).href);
  assert.equal(doing.supervisorActivityText({kind: "compacting"}), "压缩中");
  assert.equal(doing.supervisorActivityText({kind: "analyze"}), "正在分析");
  assert.equal(doing.supervisorActivityText({kind: "dispatch"}), "正在派单");
  assert.equal(doing.supervisorActivityText({kind: "scheduling"}), "正在调度");
  assert.equal(doing.supervisorActivityText({kind: "reply"}), "正在回复");
  assert.equal(doing.supervisorActivityText({kind: "review"}), "正在复核");
  assert.equal(doing.CAPITALIST_ACTIVITY_TEXT.summary, "写总结");
  assert.equal(doing.CAPITALIST_ACTIVITY_TEXT.idle, "监管中");
});
