/**
 * 收尾补派：开关决定自动补一轮还是先问用户，用户确认后才下发指令。
 *
 * 判据：开关缺失按关闭处理；同一批只自动补一轮；确认后的补派走正常指令路径（`dispatch` + 标题），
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

test("补派走向：开关关闭先问，开启后同一批只自动补一轮", () => {
  const r = WrapUpRules.of();
  assert.deepStrictEqual(r.gapRoute({autoOn: false, filledBatch: "", batch: "m1"}), {mode: "confirm", repeated: false});
  assert.deepStrictEqual(r.gapRoute({autoOn: true, filledBatch: "", batch: "m1"}), {mode: "auto"});
  // 这一批已补过，再发现缺口交由用户决定。
  assert.deepStrictEqual(r.gapRoute({autoOn: true, filledBatch: "m1", batch: "m1"}), {mode: "confirm", repeated: true});
  // 用户又提了新要求，算新的一批，可以再自动补一轮。
  assert.deepStrictEqual(r.gapRoute({autoOn: true, filledBatch: "m1", batch: "m2"}), {mode: "auto"});
});

test("开关：缺失按关闭，命令行写入后监工状态带上 auto_gap", () => {
  const root = sandbox();
  assert.strictEqual(AutoGapModel.of().read(root), false, "没有开关文件时按关闭");
  assert.strictEqual(ViewsService.of().buildSupervisorStatus(root).auto_gap, false);

  const on = CommandExecService.of().runBoardCommand(root, {action: "auto-gap", arg: "on"});
  assert.strictEqual(on.ok, true);
  assert.strictEqual(on.auto_gap, true);
  assert.strictEqual(AutoGapModel.of().read(root), true);
  assert.strictEqual(ViewsService.of().buildSupervisorStatus(root).auto_gap, true);

  const off = CommandExecService.of().runBoardCommand(root, {action: "auto-gap", arg: "off"});
  assert.strictEqual(off.auto_gap, false);
  assert.strictEqual(AutoGapModel.of().read(root), false);
});

test("开关只认 on/off：其余参数按错误拒绝，不误写", () => {
  const root = sandbox();
  assert.throws(() => CommandExecService.of().runBoardCommand(root, {action: "auto-gap", arg: "maybe"}));
  assert.strictEqual(AutoGapModel.of().read(root), false);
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

test("答复别的问题时不认领：不是待确认的补派问题就照常处理", () => {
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
  assert.strictEqual(r.finishedOf([], [{id: "9-1", status: "done"}]), false, "上一轮就没有进行中派单，不触发");
});

test("清空之后不复核：进行中派单被归档，队列清空不等于这批做完", async () => {
  const root = sandbox();
  // 清空把派单行搬进了归档目录，表里什么都没有。
  assert.strictEqual(await reviewStarts(root, ["9-1"]), 0);
});

test("取消之后不复核：用户主动取消的单不会被当成缺口再补一单", async () => {
  const root = sandbox();
  dispatchOf(root, "9-1", "canceled");
  assert.strictEqual(await reviewStarts(root, ["9-1"]), 0);
});

test("做完之后复核一次，队列本来就没有进行中派单时不复核", async () => {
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
  assert.strictEqual(reply.from, "supervisor", "这条说明由监工发给用户");
  assert.strictEqual(reply.thread, "", "监工会话，不归某个进程会话");
  assert.match(String(reply.msg_id), /^12-S2U-\d+$/, "编号：任务号取自触发消息，方向 S2U；无号会落成不能引用的视图块");

  const bubble = SupervisorLogService.of().buildSupervisorLog(root, {hours: 24}).messages.find((m) => m.id === reply.msg_id);
  assert.ok(bubble, "这条说明要作为消息出现");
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
  assert.ok(!events.includes("wrapup_gap_queued"), "不得照旧要求补派");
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
