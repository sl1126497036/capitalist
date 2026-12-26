/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 派单卡上的验收取材：判据原文与尚未给结论的插话。
 *
 * 验收面板只认这一份数据，不再从派单正文解析编号条目、也不读 `/api/state` 的检查项：
 * 判据取自记录的 `acceptance` 字段，插话按归属判定取，结论登记后立即从卡片消失。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, writeFileSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DispatchPatchModel} = require("../dist/model/dispatch/DispatchPatchModel.js");
const {DirectivesModel} = require("../dist/model/dispatch/DirectivesModel.js");
const {DirectiveRefRules} = require("../dist/model/rules/DirectiveRefRules.js");
const {DirectivesService} = require("../dist/service/loop/DirectivesService.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {MessageStreamService} = require("../dist/service/board/message/MessageStreamService.js");

const SHARD = "a";
const TID = "shard:a";
const DISPATCH = "D-acc1";
const WORKER = "W-acc1";
const ACCEPTANCE = "报告给出改前改后的行号，抽 5 条能按行号回查到原文";
const BORN = "2026-12-08T10:00:00.000Z";

function scenario() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-acceptance-"));
  RootInitModel.of().createTaskRoot({target: "验收取材", policySpec: "minimal", root});
  for (const d of [
    "runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions",
    "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root",
  ]) {
    mkdirSync(join(root, ".capitalist", d), {recursive: true});
  }

  const startedAt = new Date(Date.now() - 60_000).toISOString();
  DispatchWriteModel.of().appendDispatch(root, {
    id: DISPATCH,
    at: startedAt,
    stage: "S0",
    shard: SHARD,
    action: "改 B",
    acceptance: ACCEPTANCE,
    status: "running",
    lineage: DISPATCH,
  });

  const log = WorkersModel.of().workerLogPath(root, WORKER);
  mkdirSync(join(root, ".capitalist", "workers", WORKER), {recursive: true});
  writeFileSync(
    log,
    JSON.stringify({type: "assistant", message: {content: [{type: "text", text: "改完"}]}, __timestamp: BORN}) + "\n",
  );

  const t1 = Date.now() / 1000;
  WorkersModel.of().registerWorker(root, {
    id: WORKER,
    host: "generic",
    pid: process.pid,
    session: "sess-acc1",
    dispatch: DISPATCH,
    shard: SHARD,
    stage: "S0",
    started_at: new Date((t1 - 60) * 1000).toISOString(),
    heartbeat_at: new Date(t1 * 1000).toISOString(),
    heartbeat_ts: t1,
    status: "running",
    log,
  });
  return root;
}

function put(root, text) {
  const rec = DirectivesService.of().appendDirective(root, {text, stage: "S0"});
  assert.ok(rec, "插话应落盘成功");
  return rec;
}

function claim(root) {
  return DirectivesService.of().claimDirectives(root, {
    shard: SHARD,
    stage: "S0",
    dispatchId: DISPATCH,
    lineage: DISPATCH,
  });
}

const cardOf = (root) =>
  MessageStreamService.of()
    .messages(root, TID, SHARD, {limit: 400})
    .messages.find((m) => m.kind === "dispatch");

test("派单卡带判据原文，未声明时不带判据字段", () => {
  const root = scenario();
  assert.equal(cardOf(root).acceptance, ACCEPTANCE);

  const plain = scenario();
  DispatchWriteModel.of().appendDispatch(plain, {
    id: "D-acc2",
    at: new Date().toISOString(),
    stage: "S0",
    shard: "b",
    action: "改 C",
    status: "open",
    lineage: "D-acc2",
  });
  const other = MessageStreamService.of().messages(plain, "shard:b", "b", {limit: 400}).messages.find((m) => m.kind === "dispatch");
  assert.equal(other.acceptance, undefined, "未声明判据的派单不得凭空补出字段");
});

test("未给结论的插话逐条下发，编号与 --outcome 引用的同一串", () => {
  const root = scenario();
  const a = put(root, "先把日志里的时间改成当地时间");
  const b = put(root, "第二行\t要多带一个空行");
  claim(root);

  const card = cardOf(root);
  const rows = card.open_directives ?? [];
  assert.equal(rows.length, 2, "两条已送达且无结论的插话都应列出");
  assert.deepEqual(
    rows.map((x) => x.ref),
    [a, b].map((rec) => DirectiveRefRules.of().directiveRef(rec)),
    "编号必须是记录自身的编号，界面照抄进 --outcome 才能对上",
  );
  for (const x of rows) assert.ok(!x.text.includes("\n") && !x.text.includes("\t"), "正文压成单行");
});

test("派单卡不把启动后送达的插话显示为建单正文", () => {
  const root = scenario();
  const text = "只删除本次测试创建的临时目录";
  DirectivesService.of().appendDirective(root, {
    text,
    shard: SHARD,
    target: DISPATCH,
    lineage: DISPATCH,
  });
  const taken = claim(root);
  const action = DirectivesModel.of().spliceDirectives("改 B", taken);
  DispatchPatchModel.of().patchDispatch(root, DISPATCH, {action});

  const stream = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  const card = stream.messages.find((m) => m.kind === "dispatch");
  assert.equal(card.text, "改 B");
  assert.equal(card.cmd, "改 B");
  assert.ok(!card.text.includes(text), "派单卡正文不得包含后产生的插话");

  const say = stream.messages.find((m) => m.kind === "say" && String(m.text).includes(text));
  assert.ok(say, "插话仍按自身时间生成独立消息气泡");
});

test("登记结论后判据不再出现在卡片上", () => {
  const root = scenario();
  const a = put(root, "把表头改成中文");
  const b = put(root, "补一条回归用例");
  claim(root);

  const ref = DirectiveRefRules.of().directiveRef(a);
  const r = DirectivesService.of().markDirectiveOutcome(root, ref, "done", {by: DISPATCH});
  assert.equal(r.ok, true, "结论应写入成功");

  const refs = (cardOf(root).open_directives ?? []).map((x) => x.ref);
  assert.ok(!refs.includes(ref), "已给结论的不得继续出现在列表里");
  assert.ok(refs.includes(DirectiveRefRules.of().directiveRef(b)), "未给结论的仍在列表里");
});

test("其他派单收到的插话不计入目标派单", () => {
  const root = scenario();
  put(root, "只给同片另一单");
  DirectivesService.of().claimDirectives(root, {
    shard: SHARD,
    stage: "S0",
    dispatchId: "D-other",
    lineage: "D-other",
  });
  assert.equal(cardOf(root).open_directives, undefined, "没有未给结论的插话时不下发空数组");
});

test("权限通知不纳入验收面板，已终结派单不展示未给结论的插话", () => {
  const root = scenario();
  DirectivesService.of().appendDirective(root, {
    text: "【权限已批准】允许执行",
    shard: SHARD,
    stage: "S0",
    notice: "guard",
  });
  put(root, "需要落实的插话");
  claim(root);

  const rows = cardOf(root).open_directives ?? [];
  assert.equal(rows.length, 1, "权限通知不属于待落实要求");
  assert.ok(String(rows[0].text).includes("需要落实"));

  const ended = scenario();
  put(ended, "派单结束后仍未给结论的插话");
  claim(ended);
  DispatchPatchModel.of().patchDispatch(ended, DISPATCH, {status: "done"});
  assert.equal(cardOf(ended).open_directives, undefined, "已终结派单不再展示未给结论的插话");
});
