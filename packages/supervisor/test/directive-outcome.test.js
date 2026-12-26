/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/* CLI 终端输出默认英文，仅在 CAPITALIST_LANG=zh 时用中文；本文件断言的是中文文案。 */
process.env.CAPITALIST_LANG = "zh";

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DirectivesModel} = require("../dist/model/dispatch/DirectivesModel.js");
const {DirectiveRefRules} = require("../dist/model/rules/DirectiveRefRules.js");
const {DirectivesService} = require("../dist/service/loop/DirectivesService.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-outcome-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(base, ".capitalist", _d), {recursive: true});
  RootInitModel.of().createTaskRoot({target: "插话落实测试", policySpec: "minimal", root: base});
  return base;
}

function seed(root, id, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date().toISOString(),
    stage: "S0",
    shard: "",
    action: `做 ${id}`,
    status: "claimed",
    lineage: id,
    ...extra,
  });
}

function put(root, text, extra = {}) {
  const rec = DirectivesService.of().appendDirective(root, {text, stage: "S0", ...extra});
  assert.ok(rec, "插话应落盘成功");
  return rec;
}

function claim(root, dispatchId, extra = {}) {
  return DirectivesService.of().claimDirectives(root, {
    shard: "",
    stage: "S0",
    dispatchId,
    lineage: dispatchId,
    ...extra,
  });
}

test("同一派单可一次领取多条消息：不再被 FIFO 阻塞在队尾", () => {
  const root = sandbox();
  seed(root, "D-a");
  put(root, "第一条要求");
  put(root, "第二条要求");
  put(root, "第三条要求");

  const taken = claim(root, "D-a");
  assert.equal(taken.length, 3, "三条都应由同一派单领取");
});

test("执行中送达（limit=1）仅领取一条，其余留在队列中", () => {
  const root = sandbox();
  seed(root, "D-b");
  put(root, "第一条");
  put(root, "第二条");

  const one = claim(root, "D-b", {limit: 1, via: "hook"});
  assert.equal(one.length, 1, "hook 通道一次只允许投递一条");

  /*
   * 判据为“是否仍在队列中”，而非 isDirectiveOpen：后者判断的是“是否已落实”。
   * 已领取但无结论的消息对收工闸仍算“未落实”，两者不可混同。
   */
  const rest = DirectivesModel.of().listDirectives(root).filter((x) => x.consumed !== true);
  assert.equal(rest.length, 1, "未投递的那条不得标记为已送达");
  assert.equal(rest[0].text, "第二条");
  assert.equal(DirectiveRefRules.of().isDirectiveOpen(rest[0]), true);
});

test("领取时优先归属目标派单的插话，避免排在无归属积压之后", () => {
  const root = sandbox();
  seed(root, "D-p");
  put(root, "一天前的旧要求 A");
  put(root, "一天前的旧要求 B");
  const mine = put(root, "写给这一单的", {target: "D-p"});

  const taken = claim(root, "D-p", {limit: 1});
  assert.equal(taken.length, 1);
  assert.equal(DirectiveRefRules.of().directiveRef(taken[0]), DirectiveRefRules.of().directiveRef(mine), "精确归属的应排在最前");
});

test("字数上限仅从第二条起生效：单条超长也须送达，否则将始终阻塞队首", () => {
  const root = sandbox();
  seed(root, "D-c");
  const long = "长".repeat(500);
  put(root, long);
  put(root, "短的一条");

  const taken = claim(root, "D-c", {maxChars: 100});
  assert.equal(taken.length, 1, "第一条本身超长，仍须投递");
  assert.equal(taken[0].text, long);
});

test("送达不等于落实：消息领取之后仍记为“未落实”", () => {
  const root = sandbox();
  seed(root, "D-d");
  const rec = put(root, "改了没");

  claim(root, "D-d");
  const after = DirectiveRefRules.of().directiveByRef(root, DirectiveRefRules.of().directiveRef(rec));
  assert.equal(after.delivered, true, "应记下已送达");
  assert.equal(after.consumed, true, "队列语义不变：仍在队里为假");
  assert.equal(after.outcome, undefined);
  assert.equal(DirectiveRefRules.of().isDirectiveOpen(after), true, "无结论即未落实");
});

test("旧记录（只有 consumed、没有 delivered）按原规则读，不恢复为已送达", () => {
  const legacyDone = {at: "2026-11-01T00:00:00.000Z", at_ts: 0, type: "direct", text: "老要求", consumed: true};
  const legacyOpen = {at: "2026-11-01T00:00:00.000Z", at_ts: 0, type: "direct", text: "老要求", consumed: false};
  assert.equal(DirectiveRefRules.of().isDirectiveOpen(legacyDone), false);
  assert.equal(DirectiveRefRules.of().isDirectiveOpen(legacyOpen), true);
});

test("给了结论就算落实", () => {
  const root = sandbox();
  seed(root, "D-e");
  const rec = put(root, "这条做完了");
  claim(root, "D-e");

  const r = DirectivesService.of().markDirectiveOutcome(root, DirectiveRefRules.of().directiveRef(rec), "done", {
    note: "改了 styles.css",
    by: "D-e"
  });
  assert.equal(r.ok, true);
  const after = DirectiveRefRules.of().directiveByRef(root, DirectiveRefRules.of().directiveRef(rec));
  assert.equal(after.outcome, "done");
  assert.equal(after.outcome_note, "改了 styles.css");
  assert.equal(DirectiveRefRules.of().isDirectiveOpen(after), false);
});

test("非目标派单送出的插话不得改变目标派单的结论", () => {
  const root = sandbox();
  seed(root, "D-f");
  seed(root, "D-g");
  const rec = put(root, "送给 D-f 的话");
  claim(root, "D-f");

  const bad = DirectivesService.of().markDirectiveOutcome(root, DirectiveRefRules.of().directiveRef(rec), "done", {by: "D-g"});
  assert.equal(bad.ok, false, "其他派单不能结束指令");
  assert.match(bad.reason, /送达给/);
});

test("编号写错要报错，不静默吞掉", () => {
  const root = sandbox();
  seed(root, "D-h");
  put(root, "随便一条");

  const r = DirectivesService.of().markDirectiveOutcome(root, "M-不存在", "done", {by: "D-h"});
  assert.equal(r.ok, false);
  assert.match(r.reason, /找不到/);
});

test("结论只认 done / not_mine / blocked", () => {
  const root = sandbox();
  seed(root, "D-i");
  const rec = put(root, "一条要求");
  claim(root, "D-i");

  const r = DirectivesService.of().markDirectiveOutcome(root, DirectiveRefRules.of().directiveRef(rec), "whatever", {by: "D-i"});
  assert.equal(r.ok, false);
});

test("not_mine / blocked 缺少说明时须拒绝：不得用“已知悉”一类空话替代必要说明", () => {
  const root = sandbox();
  seed(root, "D-i2");
  const a = put(root, "一条要求");
  const b = put(root, "另一条要求");
  claim(root, "D-i2");

  const badA = DirectivesService.of().markDirectiveOutcome(root, DirectiveRefRules.of().directiveRef(a), "not_mine", {by: "D-i2"});
  assert.equal(badA.ok, false);
  assert.match(badA.reason, /该归哪一单/);

  const badB = DirectivesService.of().markDirectiveOutcome(root, DirectiveRefRules.of().directiveRef(b), "blocked", {by: "D-i2"});
  assert.equal(badB.ok, false);
  assert.match(badB.reason, /受阻原因/);

  const okA = DirectivesService.of().markDirectiveOutcome(root, DirectiveRefRules.of().directiveRef(a), "not_mine", {
    by: "D-i2",
    note: "该归 #36",
  });
  assert.equal(okA.ok, true);
});

test("openDirectivesOf 只列目标派单送出、且尚无结论的", () => {
  const root = sandbox();
  seed(root, "D-j");
  seed(root, "D-k");
  const a = put(root, "给 D-j 的第一条");
  const b = put(root, "给 D-j 的第二条");
  const c = put(root, "给 D-k 的一条");

  claim(root, "D-j", {maxChars: 20});
  claim(root, "D-k");

  const open = DirectivesModel.of().openDirectivesOf(root, "D-j");
  assert.ok(open.length >= 1, "目标派单送出的无结论的应被列出");
  for (const x of open) assert.equal(x.delivered_by, "D-j");

  /* 结掉一条之后不应再出现。 */
  DirectivesService.of().markDirectiveOutcome(root, DirectiveRefRules.of().directiveRef(a), "done", {by: "D-j"});
  const after = DirectivesModel.of().openDirectivesOf(root, "D-j").map((d) => DirectiveRefRules.of().directiveRef(d));
  assert.ok(!after.includes(DirectiveRefRules.of().directiveRef(a)), "已结束的不再阻断收工");
  assert.ok(DirectiveRefRules.of().directiveRef(c).length > 0 && DirectiveRefRules.of().directiveRef(b).length > 0);
});

const {spawnSync} = require("node:child_process");
const {MqService} = require("../dist/service/loop/MqService.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");

function runCli(args) {
  const r = spawnSync(process.execPath, [join(__dirname, "..", "dist", "api", "cli", "CliEntry.js"), ...args], {
    encoding: "utf8",
  });
  return {code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`};
}

function refPattern(ref) {
  return new RegExp(String(ref).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
}

test("收工闸：已投递但无结论，不得结束，并直接给出可复制的命令行", () => {
  const root = sandbox();
  seed(root, "D-cli");
  put(root, "这条要回报");
  /* 行号在领取时写入：取领取结果里的那条，才是 worker 会看到的编号。 */
  const [rec] = claim(root, "D-cli");

  const denied = runCli(["report", "D-cli", "--status", "done", "--note", "做完了", "--root", root]);
  assert.equal(denied.code, 1, `无结论必须阻断：${denied.out}`);
  assert.match(denied.out, /未给出结论/);
  assert.match(denied.out, /--outcome/, "须给出可直接复制的命令行，否则每次被拒后都要重新猜测格式");
  assert.match(denied.out, refPattern(DirectiveRefRules.of().directiveShortRef(rec)), "要点明是哪一条");
});

test("收工闸：给了结论就放行", () => {
  const root = sandbox();
  seed(root, "D-cli2");
  const rec = put(root, "这条已做完");
  claim(root, "D-cli2");

  const ok = runCli([
    "report",
    "D-cli2",
    "--status",
    "done",
    "--note",
    "改完了 styles.css",
    "--outcome",
    `${DirectiveRefRules.of().directiveRef(rec)}=done`,
    "--root",
    root,
  ]);
  assert.equal(ok.code, 0, ok.out);
});

test("收工闸：结论写成 not_mine 同样视为已给结论，不再阻断", () => {
  const root = sandbox();
  seed(root, "D-cli3");
  const rec = put(root, "这条其实属于别的单");
  claim(root, "D-cli3");

  const ok = runCli([
    "report",
    "D-cli3",
    "--status",
    "done",
    "--note",
    "该归 #36",
    "--outcome",
    `${DirectiveRefRules.of().directiveRef(rec)}=not_mine:该归 #36`,
    "--root",
    root,
  ]);
  assert.equal(ok.code, 0, ok.out);
  const after = DirectiveRefRules.of().directiveByRef(root, DirectiveRefRules.of().directiveRef(rec));
  assert.equal(after.outcome, "not_mine");
  assert.equal(after.outcome_note, "该归 #36");
});

test("收工闸：outcome 格式写错当场报错，不静默当成没写", () => {
  const root = sandbox();
  seed(root, "D-cli4");
  put(root, "一条要求");
  claim(root, "D-cli4");

  const bad = runCli([
    "report",
    "D-cli4",
    "--status",
    "done",
    "--note",
    "x",
    "--outcome",
    "随便写的",
    "--root",
    root,
  ]);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /格式不对/);
});

test("同链重试派单不继承上一派单已送达的插话", () => {
  const root = sandbox();
  seed(root, "D-1", {status: "failed"});
  seed(root, "D-2", {lineage: "D-1"});
  const rec = put(root, "只给上一单的遗留要求", {target: "D-1", lineage: "D-1"});
  claim(root, "D-1");
  assert.equal(DirectiveRefRules.of().directiveByRef(root, DirectiveRefRules.of().directiveRef(rec)).delivered_by, "D-1");

  const open = DirectivesModel.of().openDirectivesOf(root, "D-2").map((d) => DirectiveRefRules.of().directiveRef(d));
  assert.ok(!open.includes(DirectiveRefRules.of().directiveRef(rec)), "已送达上一派单的插话不得计入重试派单的待办");

  const rejected = DirectivesService.of().markDirectiveOutcome(root, DirectiveRefRules.of().directiveRef(rec), "done", {by: "D-2"});
  assert.equal(rejected.ok, false, "非送达派单不得修改上一派单插话的结论");

  const res = runCli(["report", "D-2", "--status", "done", "--note", "完成", "--root", root]);
  assert.equal(res.code, 0, `上一派单已终结的遗留插话不得阻断同链重试派单收工：${res.out}`);
});

test("权限通知不纳入收工闸、验收列表与对账材料", () => {
  const root = sandbox();
  seed(root, "D-n");
  const rec = put(root, "【权限已批准】允许执行", {notice: "guard"});
  claim(root, "D-n");

  assert.equal(DirectivesModel.of().openDirectivesOf(root, "D-n").length, 0, "权限通知不属于待落实要求");
  const dispatch = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === "D-n");
  assert.equal(MqService.of().directiveLedgerFor(root, dispatch).length, 0, "权限通知不纳入对账材料");

  const res = runCli(["report", "D-n", "--status", "done", "--note", "完成", "--root", root]);
  assert.equal(res.code, 0, `权限通知不得阻断收工：${res.out}`);
  assert.ok(!res.out.includes(DirectiveRefRules.of().directiveRef(rec)));
});

test("权限通知拼入正文时不编号、无需逐条回报结论", () => {
  const root = sandbox();
  seed(root, "D-splice");
  const rec = put(root, "【权限已批准】允许执行", {notice: "guard"});
  const taken = claim(root, "D-splice");
  assert.equal(taken.length, 1, "权限通知应可被领取并随派单传入");
  const action = DirectivesModel.of().spliceDirectives("做 D-splice", taken);
  const ref = DirectiveRefRules.of().directiveShortRef(rec);
  assert.ok(action.includes("【权限已批准】允许执行"), "通知正文不得丢失");
  assert.ok(!action.includes(`[${ref}]`), "权限通知不编号");
  assert.ok(!action.includes("每条均须给出结论"), "纯通知无需逐条回报结论");
});

test("权限通知不纳入用户指令", () => {
  const root = sandbox();
  seed(root, "D-words");
  put(root, "用户提的要求", {target: "D-words"});
  put(root, "【权限已批准】允许执行", {notice: "guard", target: "D-words"});
  claim(root, "D-words");
  const dispatch = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === "D-words");
  const words = MqService.of().userWordsFor(root, dispatch);
  assert.ok(words.some((w) => w.includes("用户提的要求")), "用户指令应列入用户消息列表");
  assert.ok(!words.some((w) => w.includes("权限已批准")), "权限通知不得列入用户消息列表");
});
