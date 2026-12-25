/**
 * 收尾补派：模式决定自动补派的轮次上限，用尽后转为询问，用户确认后才下发指令。
 *
 * 判据：模式缺失按不补派处理；轮次按批次累计；确认后的补派走正常指令路径（`dispatch` + 标题），
 * 且不再写下一步、不重开原派单。没有派单的问题不进工作进程简报。
 */

const test = require("node:test");
const assert = require("node:assert");
const {existsSync, mkdirSync, mkdtempSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {AutoGapModel} = require("../dist/model/record/AutoGapModel.js");
const {WrapUpStateModel} = require("../dist/model/record/WrapUpStateModel.js");
const {WrapUpRules} = require("../dist/model/rules/WrapUpRules.js");
const {ViewsService} = require("../dist/service/board/view/ViewsService.js");
const {CommandExecService} = require("../dist/service/board/command/CommandExecService.js");
const {AnswerService} = require("../dist/service/loop/AnswerService.js");
const {WrapUpService} = require("../dist/service/loop/WrapUpService.js");
const {PostDispatchPhase} = require("../dist/service/loop/phases/PostDispatchPhase.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {BriefModel} = require("../dist/model/message/BriefModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {SupervisorLogService} = require("../dist/service/board/message/SupervisorLogService.js");

const DIRS = ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-wrapup-gap-"));
  for (const d of DIRS) mkdirSync(join(root, ".capitalist", d), {recursive: true});
  return root;
}

function seedAsk(root, extra = {}) {
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "qa.jsonl"), [
    {
      type: "ask",
      id: "Q1",
      status: "open",
      at: new Date().toISOString(),
      text: "已自动补派一轮，仍未达到要求。是否再补一轮？",
      kind: "confirm",
      options: ["补派", "不补派"],
      allow_note: true,
      by: "supervisor",
      ...extra,
    },
  ]);
}

function readDirectives(root) {
  const p = join(root, ".capitalist", "ledger", "supervisor-direct.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("补派走向：未达上限自动补派，用尽后交由用户决定", () => {
  const r = WrapUpRules.of();
  const route = (limit, filledRounds, filledBatch, batch) =>
    r.gapRoute({limit, filledRounds, filledBatch, batch});
  // 不补派：任何缺口均先询问用户。
  assert.deepStrictEqual(route(0, 0, "", "m1"), {mode: "confirm", filled: 0});
  // 单轮：补派一次后即交由用户决定。
  assert.deepStrictEqual(route(1, 0, "", "m1"), {mode: "auto", filled: 0});
  assert.deepStrictEqual(route(1, 1, "m1", "m1"), {mode: "confirm", filled: 1});
  // 多轮：未达上限继续补派，到达上限转为询问。
  assert.deepStrictEqual(route(3, 1, "m1", "m1"), {mode: "auto", filled: 1});
  assert.deepStrictEqual(route(3, 3, "m1", "m1"), {mode: "confirm", filled: 3});
  // 用户再发新消息，视为新批次，轮次重新计数。
  assert.deepStrictEqual(route(1, 1, "m1", "m2"), {mode: "auto", filled: 0});
  // 无限制：不受轮次约束，持续补派。
  assert.deepStrictEqual(route(Infinity, 5, "m1", "m1"), {mode: "auto", filled: 5});
});

test("模式：缺失按不补派，命令行写入后监工状态带回模式与轮次", () => {
  const root = sandbox();
  assert.deepStrictEqual(AutoGapModel.of().read(root), {mode: "off", rounds: 0}, "配置文件缺失时按不补派");
  assert.deepStrictEqual(ViewsService.of().buildSupervisorStatus(root).auto_gap, {mode: "off", rounds: 0});

  const three = CommandExecService.of().runBoardCommand(root, {action: "auto-gap", arg: "3"});
  assert.strictEqual(three.ok, true);
  assert.deepStrictEqual(three.auto_gap, {mode: "limited", rounds: 3});
  assert.deepStrictEqual(AutoGapModel.of().read(root), {mode: "limited", rounds: 3});
  assert.deepStrictEqual(ViewsService.of().buildSupervisorStatus(root).auto_gap, {mode: "limited", rounds: 3});
  assert.match(three.effective, /3 轮/);

  const unlimited = CommandExecService.of().runBoardCommand(root, {action: "auto-gap", arg: "unlimited"});
  assert.deepStrictEqual(unlimited.auto_gap, {mode: "unlimited", rounds: 0});
  assert.strictEqual(AutoGapModel.of().limitOf(AutoGapModel.of().read(root)), Infinity);

  const off = CommandExecService.of().runBoardCommand(root, {action: "auto-gap", arg: "off"});
  assert.deepStrictEqual(off.auto_gap, {mode: "off", rounds: 0});
  assert.strictEqual(AutoGapModel.of().limitOf(AutoGapModel.of().read(root)), 0);
});

test("旧开关按补派 1 轮换算：命令行 on 与旧配置文件均读出同一模式", () => {
  const root = sandbox();
  const legacy = CommandExecService.of().runBoardCommand(root, {action: "auto-gap", arg: "on"});
  assert.deepStrictEqual(legacy.auto_gap, {mode: "limited", rounds: 1});

  JsonFileUtils.of().writeJson(join(root, ".capitalist", "config", "auto-gap.json"), {on: true, at: "", by: "user"});
  assert.deepStrictEqual(AutoGapModel.of().read(root), {mode: "limited", rounds: 1});
  assert.strictEqual(AutoGapModel.of().limitOf(AutoGapModel.of().read(root)), 1);
});

test("模式仅接受合法值：轮次限制在 1–99，其余值按参数错误拒绝且不写入配置", () => {
  const root = sandbox();
  assert.throws(() => CommandExecService.of().runBoardCommand(root, {action: "auto-gap", arg: "maybe"}));
  assert.throws(() => CommandExecService.of().runBoardCommand(root, {action: "auto-gap", arg: "-2"}));
  assert.throws(() => CommandExecService.of().runBoardCommand(root, {action: "auto-gap", arg: "1.5"}));
  assert.throws(() => CommandExecService.of().runBoardCommand(root, {action: "auto-gap", arg: "100"}));
  assert.deepStrictEqual(AutoGapModel.of().read(root), {mode: "off", rounds: 0});

  const max = CommandExecService.of().runBoardCommand(root, {action: "auto-gap", arg: "99"});
  assert.deepStrictEqual(max.auto_gap, {mode: "limited", rounds: 99});
  assert.strictEqual(AutoGapModel.of().limitOf(AutoGapModel.of().read(root)), 99);
});

test("轮次上限只有一处来源：上限由服务端下发，手写文件读入时按上限截断", () => {
  const root = sandbox();
  assert.strictEqual(
    ViewsService.of().buildSupervisorStatus(root).auto_gap_max_rounds,
    AutoGapModel.MAX_ROUNDS,
    "看板数字框的上限由服务端下发",
  );
  JsonFileUtils.of().writeJson(join(root, ".capitalist", "config", "auto-gap.json"), {mode: "limited", rounds: 500});
  assert.deepStrictEqual(AutoGapModel.of().read(root), {mode: "limited", rounds: AutoGapModel.MAX_ROUNDS});
});

test("轮次状态：旧文件只有批次标记时按已补 1 轮读入，写回时包含轮次", () => {
  const root = sandbox();
  const p = join(root, ".capitalist", "runtime", "wrapup.json");
  JsonFileUtils.of().writeJson(p, {filled_batch: "m1", at: ""});
  const s = WrapUpStateModel.of().read(root);
  assert.strictEqual(s.filled_batch, "m1");
  assert.strictEqual(s.filled_rounds, 1);

  WrapUpStateModel.of().save(root, {filled_batch: "m1", filled_rounds: 2});
  assert.deepStrictEqual(WrapUpStateModel.of().read(root), {filled_batch: "m1", filled_rounds: 2});
});

test("确认补派：按原拟订内容下发一轮指令，标题照搬，不再写下一步", () => {
  const root = sandbox();
  seedAsk(root);
  WrapUpStateModel.of().save(root, {
    pending: {
      ask: "Q1",
      at: new Date().toISOString(),
      why: "缺一段收尾说明",
      items: [
        {action: "补写 packages/supervisor 的收尾说明", title: "补写收尾说明"},
        {action: "补测开关命令的落盘", title: "补测开关命令"},
      ],
    },
  });

  const res = AnswerService.of().answerQuestion(root, "Q1", {choice: "补派", by: "user"});
  assert.strictEqual(res.ok, true, res.why);
  assert.strictEqual(res.resumed, "", "补派不重开原派单");

  const list = readDirectives(root).filter((r) => r.action === "dispatch");
  assert.strictEqual(list.length, 2, "一轮可以补多个派单");
  assert.deepStrictEqual(
    list.map((r) => r.title),
    ["补写收尾说明", "补测开关命令"],
  );
  assert.ok(list.every((r) => r.via === "capitalist"), "补派与正常派单同源");
  assert.strictEqual(WrapUpStateModel.of().read(root).pending, undefined, "处理完清除待确认");
});

test("确认补派不清零已补轮次：后续缺口仍按轮次上限判定", () => {
  const root = sandbox();
  seedAsk(root);
  WrapUpStateModel.of().save(root, {
    filled_batch: "m1",
    filled_rounds: 3,
    pending: {
      ask: "Q1",
      at: new Date().toISOString(),
      why: "缺一段",
      items: [{action: "补一段", title: "补一段"}],
    },
  });

  AnswerService.of().answerQuestion(root, "Q1", {choice: "补派", by: "user"});
  const s = WrapUpStateModel.of().read(root);
  assert.strictEqual(s.pending, undefined, "答复后清除待确认");
  assert.strictEqual(s.filled_batch, "m1", "批次标记保留");
  assert.strictEqual(s.filled_rounds, 3, "答复不重置已补轮次");
});

test("放弃补派：不下发指令，只记一笔结论", () => {
  const root = sandbox();
  seedAsk(root);
  WrapUpStateModel.of().save(root, {
    pending: {ask: "Q1", at: new Date().toISOString(), why: "缺一段", items: [{action: "补一段", title: "补一段"}]},
  });

  const res = AnswerService.of().answerQuestion(root, "Q1", {choice: "不补派", by: "user"});
  assert.strictEqual(res.ok, true, res.why);
  assert.strictEqual(readDirectives(root).length, 0);
  assert.strictEqual(WrapUpStateModel.of().read(root).pending, undefined);
});

test("答复其他问题时不认领：非待确认的补派问题照常处理", () => {
  const root = sandbox();
  seedAsk(root);
  WrapUpStateModel.of().save(root, {
    pending: {
      ask: "Q2",
      at: new Date().toISOString(),
      why: "另一件事",
      items: [{action: "补另一件", title: "补另一件"}]
    },
  });

  AnswerService.of().answerQuestion(root, "Q1", {choice: "不补派", by: "user"});
  assert.strictEqual(readDirectives(root).length, 0, "问题与待确认轮次对不上，不建单");
  assert.strictEqual(WrapUpStateModel.of().read(root).pending?.ask, "Q2", "别的轮次不受影响");
});

test("无派单的问题不纳入工作进程简报，也不据此判为有待裁决", () => {
  const root = sandbox();
  InboxModel.of().appendAsk(root, {question: "是否再补一轮？", kind: "confirm", options: ["补派", "不补派"]});

  const brief = BriefModel.of().buildBrief({root, state: {}, policy: {}, mode: "default"});
  assert.ok(!brief.includes("待裁决"), brief);
});

test("有派单的问题仍进简报：工作进程要知道有裁决在等", () => {
  const root = sandbox();
  InboxModel.of().appendAsk(root, {
    question: "这一步要不要继续",
    dispatch: "D-1",
    kind: "choice",
    options: ["继续", "停下"]
  });
  LedgerModel.of().recordEvent(root, "ask_created", {ask: "Q1"});

  const brief = BriefModel.of().buildBrief({root, state: {}, policy: {}, mode: "default"});
  assert.ok(brief.includes("待裁决 1 条"), brief);
});

// 一张派单：`status` 直接写终态即可模拟“做完 / 取消”。
function dispatchOf(root, id, status) {
  DispatchWriteModel.of().appendDispatch(root, {at: new Date().toISOString(), stage: "S0", action: "做事", status, id});
}

// 收尾观察阶段的上下文：暂停态跳过停滞判定，其余字段按这一阶段用到的填。
function phaseCtx(root, prevLive) {
  const rt = {
    root,
    prevLive,
    wrapUpRunning: false,
    doneAnnounced: false,
    stall: {sig: "", ticks: 0, reported: false},
    workerTimeoutSec: 600,
    detail: () => {
    },
    out: () => {
    },
  };
  return {rt, tick: 1, state: null, policy: {}, pause: {}, capacity: 1, verdict: "continue"};
}

// 跑一轮收尾观察，返回收尾复核被启动的次数。复核本体换成计数桩，不碰模型。
async function reviewStarts(root, prevLive) {
  const svc = WrapUpService.of();
  const orig = svc.wrapUpRun;
  let calls = 0;
  svc.wrapUpRun = async () => {
    calls += 1;
  };
  try {
    PostDispatchPhase.of().run(phaseCtx(root, prevLive));
    await Promise.resolve();
    await Promise.resolve();
    return calls;
  } finally {
    svc.wrapUpRun = orig;
  }
}

test("收尾判定：只认自然结束，用户取消与清空归档都不算做完", () => {
  const r = WrapUpRules.of();
  assert.strictEqual(r.finishedOf(["9-1"], [{id: "9-1", status: "done"}]), true, "做完");
  assert.strictEqual(r.finishedOf(["9-1"], [{id: "9-1", status: "failed"}]), true, "失败也算这一轮有结论");
  assert.strictEqual(r.finishedOf(["9-1"], [{id: "9-1", status: "canceled"}]), false, "用户取消的派单不算做完");
  assert.strictEqual(r.finishedOf(["9-1"], []), false, "清空归档移走记录，查不到即不算做完");
  assert.strictEqual(r.finishedOf([], [{id: "9-1", status: "done"}]), false, "上一轮便无进行中派单，不触发");
});

test("清空之后不复核：进行中派单被归档，队列清空不等于该批已完成", async () => {
  const root = sandbox();
  // 清空把派单行搬进了归档目录，表里什么都没有。
  assert.strictEqual(await reviewStarts(root, ["9-1"]), 0);
});

test("取消之后不复核：用户主动取消的派单不会被误判为缺口而再次补派", async () => {
  const root = sandbox();
  dispatchOf(root, "9-1", "canceled");
  assert.strictEqual(await reviewStarts(root, ["9-1"]), 0);
});

test("完成后复核一次，队列原本就无进行中派单时不复核", async () => {
  const done = sandbox();
  dispatchOf(done, "9-1", "done");
  assert.strictEqual(await reviewStarts(done, ["9-1"]), 1);

  const idle = sandbox();
  assert.strictEqual(await reviewStarts(idle, []), 0, "启动后队列一直是空的，无需复核");
});

test("复核结论带编号：按触发那条用户消息发 S2U，回复对象是用户", () => {
  const root = sandbox();
  seedAsk(root);
  LedgerModel.of().recordEvent(root, "supervisor_chat_ask", {
    from: "user",
    text: "这个完成了吗",
    msg_id: "12-U2S-1796800000000",
  });
  WrapUpStateModel.of().save(root, {
    pending: {ask: "Q1", at: new Date().toISOString(), why: "缺一段", items: [{action: "补一段", title: "补一段"}]},
  });

  AnswerService.of().answerQuestion(root, "Q1", {choice: "补派", by: "user"});

  const reply = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)).find((e) => e.event === "supervisor_reply");
  assert.ok(reply, "补派前要在会话里留一句说明");
  assert.strictEqual(reply.from, "supervisor", "该说明由监工发给用户");
  assert.strictEqual(reply.thread, "", "监工会话，不归某个进程会话");
  assert.match(String(reply.msg_id), /^12-S2U-\d+$/, "编号：任务号取自触发消息，方向 S2U；无号会落成不能引用的视图块");

  const bubble = SupervisorLogService.of().buildSupervisorLog(root, {hours: 24}).messages.find((m) => m.id === reply.msg_id);
  assert.ok(bubble, "该说明应作为消息出现");
  assert.ok(!bubble.view, "有编号才是消息；视图块不显示号、也不能引用");
});

test("换会话翻篇：上一代的批次不复核，也不写结束总结", async () => {
  const root = sandbox();
  seedAsk(root);
  LedgerModel.of().recordEvent(root, "supervisor_chat_ask", {
    from: "user",
    text: "这个完成了吗",
    msg_id: "12-U2S-1796800000000"
  });
  LedgerModel.of().recordEvent(root, "chat_session_new", {});

  assert.strictEqual(WrapUpService.of().batchInSession(root), false, "用户消息早于最后一次换会话");
  const out = [];
  await WrapUpService.of().wrapUpRun(root, (s) => out.push(s));

  const events = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)).map((e) => e.event);
  assert.ok(events.includes("wrapup_skipped"), "跳过要留痕");
  assert.ok(!events.includes("wrapup_gap_queued"), "不得照常要求补派");
  assert.ok(!events.includes("supervisor_reply"), "空会话里不应出现说明");

  LedgerModel.of().recordEvent(root, "supervisor_chat_ask", {
    from: "user",
    text: "那这个呢",
    msg_id: "13-U2S-1796800009000"
  });
  assert.strictEqual(WrapUpService.of().batchInSession(root), true, "换会话后用户又说了话，这批属于当前会话");
});

test("没换过会话照常复核：命令行派单没有会话边界也算当前", () => {
  const root = sandbox();
  LedgerModel.of().recordEvent(root, "supervisor_chat_ask", {
    from: "user",
    text: "跑一下",
    msg_id: "1-U2S-1796800000000"
  });
  assert.strictEqual(WrapUpService.of().batchInSession(root), true);
  assert.strictEqual(WrapUpService.of().batchInSession(sandbox()), true, "一条用户消息都没有时同根任务算同一批");
});

// 缺口通道：直接调用 handleGap，覆盖“读状态 → 模式路由 → 写指令 → 写回轮次”整条链路。
function gapItemsOf(titles) {
  return titles.map((title) => ({action: `补：${title}`, title}));
}

test("缺口按批次累计：两次缺口顺次补派，达到上限后转为询问", () => {
  const root = sandbox();
  AutoGapModel.of().write(root, {mode: "limited", rounds: 2});
  const svc = WrapUpService.of();
  const items = gapItemsOf(["补一段说明"]);

  assert.strictEqual(svc.handleGap(root, items, "缺一段说明").verdict, "gap");
  assert.strictEqual(WrapUpStateModel.of().read(root).filled_rounds, 1, "第一轮补派记 1 轮");
  assert.strictEqual(readDirectives(root).length, 1, "本轮只下发一条指令");

  assert.strictEqual(svc.handleGap(root, items, "还缺一段说明").verdict, "gap");
  assert.strictEqual(WrapUpStateModel.of().read(root).filled_rounds, 2, "第二轮补派记 2 轮");
  assert.strictEqual(readDirectives(root).length, 2);

  // 上限用尽：不再写指令，改为登记确认问题，轮次不再增长。
  assert.strictEqual(svc.handleGap(root, items, "仍缺一段说明").verdict, "ask");
  assert.strictEqual(WrapUpStateModel.of().read(root).filled_rounds, 2);
  assert.strictEqual(readDirectives(root).length, 2, "转为询问后不再下发指令");

  const rounds = JsonFileUtils.of()
    .readJsonl(LedgerModel.of().eventsPath(root))
    .filter((e) => e.event === "wrapup_gap_queued")
    .map((e) => e.rounds);
  assert.deepStrictEqual(rounds, [1, 2], "事件记录的是累计到本轮的轮次");
});

test("用户发新消息视为新批次：轮次从 0 重新计数，仍可继续补派", () => {
  const root = sandbox();
  AutoGapModel.of().write(root, {mode: "limited", rounds: 2});
  const svc = WrapUpService.of();
  const items = gapItemsOf(["补一段说明"]);

  svc.handleGap(root, items, "缺一段说明");
  svc.handleGap(root, items, "还缺一段说明");
  assert.strictEqual(WrapUpStateModel.of().read(root).filled_rounds, 2, "先用尽旧批次的轮次");

  LedgerModel.of().recordEvent(root, "supervisor_chat_ask", {
    from: "user",
    text: "另外再补一份说明",
    msg_id: "14-U2S-1796800010000",
  });
  assert.strictEqual(svc.handleGap(root, items, "新消息里还缺一段").verdict, "gap");
  const s = WrapUpStateModel.of().read(root);
  assert.strictEqual(s.filled_batch, "14-U2S-1796800010000", "批次标记切换为新消息");
  assert.strictEqual(s.filled_rounds, 1, "新批次重新计数");
});

test("在途复核复用：并发两次复核只发一次判定与一轮补派", async () => {
  const root = sandbox();
  // 补派轮次设为 1 轮：第一轮自动补派，之后转为询问，便于区分两次调用。
  AutoGapModel.of().write(root, {mode: "limited", rounds: 1});
  const svc = WrapUpService.of();
  const orig = svc.reviewCore;
  let calls = 0;
  svc.reviewCore = async () => {
    calls += 1;
    // 判定通道慢于 tick，两条入口会在这段窗口内重叠。
    await new Promise((r) => setTimeout(r, 20));
    return svc.handleGap(root, gapItemsOf(["补一段说明"]), "缺一段说明");
  };
  try {
    const [a, b] = await Promise.all([
      svc.reviewRun(root, () => {}),
      svc.reviewRun(root, () => {}),
    ]);
    assert.strictEqual(calls, 1, "同一任务根同时只执行一次判定");
    assert.deepStrictEqual(a, b, "后到的入口复用同一份结果");
    assert.strictEqual(readDirectives(root).length, 1, "只补一轮");
    assert.strictEqual(WrapUpStateModel.of().read(root).filled_rounds, 1, "轮次只记一次");

    const again = await svc.reviewRun(root, () => {});
    assert.strictEqual(calls, 2, "上一次结束后再触发才重新判定");
    assert.strictEqual(again.verdict, "ask", "第二次复核已无余量，转为询问");
  } finally {
    svc.reviewCore = orig;
  }
});

test("补派说明拼接：原因与标题自带句末标点时不出现连续句号", () => {
  const svc = WrapUpService.of();
  const one = svc.roundSay("用户要求尚未落实。", [{action: "做事", title: "返工猫形象"}]);
  assert.strictEqual(one, "复核发现缺口：用户要求尚未落实。补派一条派单：返工猫形象。");
  assert.doesNotMatch(one, /。。/);
  const multi = svc.roundSay("缺口一！", [{action: "做事", title: "A。"}, {action: "做事", title: "B"}]);
  assert.strictEqual(multi, "复核发现缺口：缺口一。补派 2 条派单：1. A；2. B。");
  assert.doesNotMatch(multi, /。。/);
  const blank = svc.roundSay("。", [{action: "做事", title: "C"}]);
  assert.strictEqual(blank, "复核发现缺口：任务未达要求。补派一条派单：C。");
});
