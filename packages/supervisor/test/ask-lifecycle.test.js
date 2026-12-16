/**
 * 问题的生命周期与答复落地。
 *
 * 判据：
 * - 答复落地不依赖是否存在其他派单：落地阶段排在待命之前，队列为空时同样执行。
 * - 补派确认的答复当场写入结论，落地流程不会对同一条答复重复判定。
 * - 所属对象已消失的答复（问题已关闭、派单已不在记录）直接作废，不进入判定、不追加提问。
 * - 问题随派单清空而关闭，未答问题不会在后续任务中弹出。
 */

const test = require("node:test");
const assert = require("node:assert");
const {existsSync, mkdirSync, mkdtempSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {AnswerService} = require("../dist/service/loop/AnswerService.js");
const {AskLifecycleService} = require("../dist/service/loop/AskLifecycleService.js");
const {InboxService} = require("../dist/service/loop/InboxService.js");
const {BrainService} = require("../dist/service/judge/BrainService.js");
const {LandingPhase} = require("../dist/service/loop/phases/LandingPhase.js");
const {WrapUpService} = require("../dist/service/loop/WrapUpService.js");
const {WrapUpStateModel} = require("../dist/model/record/WrapUpStateModel.js");
const {TriageService} = require("../dist/service/judge/TriageService.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {AskAnswerRules} = require("../dist/domain/ask/AskAnswerRules.js");

const DIRS = ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ask-lifecycle-"));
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
      text: "这一步要不要继续做",
      kind: "choice",
      options: ["继续", "停下"],
      allow_note: true,
      ...extra,
    },
  ]);
}

function seedDispatch(root, extra = {}) {
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"), [
    {
      id: "D-1",
      at: new Date(Date.now() - 60_000).toISOString(),
      status: "open",
      action: "把这一节补完",
      title: "补完这一节",
      shard: "s1",
      lineage: "D-1",
      ...extra,
    },
  ]);
}

function seedGapAsk(root) {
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
    },
  ]);
  WrapUpStateModel.of().save(root, {
    pending: {
      ask: "Q1",
      at: new Date().toISOString(),
      why: "缺一段收尾说明",
      items: [{action: "补写收尾说明", title: "补写收尾说明"}],
    },
  });
}

function stubJudge(impl) {
  const svc = TriageService.of();
  const prev = svc.judgeAnswer;
  svc.judgeAnswer = impl;
  return () => {
    svc.judgeAnswer = prev;
  };
}

function stubBrain(impl) {
  const svc = BrainService.of();
  const prev = svc.decide;
  svc.decide = impl;
  return () => {
    svc.decide = prev;
  };
}

function settled() {
  return new Promise((r) => setTimeout(r, 20));
}

function events(root, name) {
  return JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)).filter((e) => String(e.event) === name);
}

function readDirectives(root) {
  const p = join(root, ".capitalist", "ledger", "supervisor-direct.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("补派确认的答复当场写入结论，落地流程不再重复判定", async () => {
  const root = sandbox();
  seedGapAsk(root);

  const res = AnswerService.of().answerQuestion(root, "Q1", {choice: "补派"});
  assert.strictEqual(res.ok, true, res.why);
  assert.strictEqual(readDirectives(root).filter((r) => r.action === "dispatch").length, 1, "补派已下发");

  const answers = InboxModel.of().readInbox(root).rows.filter((r) => r.type === "answer");
  assert.strictEqual(answers.length, 1);
  assert.strictEqual(answers[0].outcome, "instruct", "认领即落地，结论必须写入答复行");
  assert.deepStrictEqual(AskAnswerRules.of().pendingOf(InboxModel.of().readInbox(root).rows), []);

  // 落地流程再次执行时不再判定：没有待落地答复，判定通道一次也不应被调用。
  let calls = 0;
  const restore = stubJudge(async () => {
    calls += 1;
    return {outcome: "wait", why: "不该走到这里", ask: {question: "这一轮补派做到什么结果就算完成？", options: ["a", "b"]}, fallback: false};
  });
  try {
    await AnswerService.of().applyPending(root, () => {});
    assert.strictEqual(calls, 0, "已落地的答复不得进入判定");
  } finally {
    restore();
  }
  assert.strictEqual(InboxModel.of().openInboxAsks(root).length, 0, "不得追加出新问题");
});

test("放弃补派同样写入结论", () => {
  const root = sandbox();
  seedGapAsk(root);

  const res = AnswerService.of().answerQuestion(root, "Q1", {choice: "不补派"});
  assert.strictEqual(res.ok, true, res.why);
  const answers = InboxModel.of().readInbox(root).rows.filter((r) => r.type === "answer");
  assert.strictEqual(answers[0].outcome, "discard");
  assert.strictEqual(WrapUpStateModel.of().read(root).pending, undefined);
  assert.strictEqual(readDirectives(root).filter((r) => r.action === "dispatch").length, 0);
});

test("所属派单已不在记录：答复作废，不进入判定、不追加提问", async () => {
  const root = sandbox();
  seedAsk(root, {dispatch: "D-9"});

  const res = AnswerService.of().answerQuestion(root, "Q1", {choice: "继续"});
  assert.strictEqual(res.ok, true, res.why);

  let calls = 0;
  const restore = stubJudge(async () => {
    calls += 1;
    return {outcome: "wait", why: "不该走到这里", ask: {question: "还要继续吗？", options: ["要", "不要"]}, fallback: false};
  });
  try {
    await AnswerService.of().applyPending(root, () => {});
    assert.strictEqual(calls, 0, "无投递对象的答复不进入判定");
  } finally {
    restore();
  }
  assert.strictEqual(events(root, "answer_dropped")[0].reason, "dispatch_missing");
  assert.strictEqual(InboxModel.of().readInbox(root).rows.filter((r) => r.type === "answer")[0].outcome, "discard");
  assert.strictEqual(InboxModel.of().openInboxAsks(root).length, 0);
});

test("问题已关闭：答复作废，且不再接受新的答复", async () => {
  const root = sandbox();
  // 关闭与作答可能来自不同进程或旧版本记录：问题已关闭，答复却已写入。
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "qa.jsonl"), [
    {type: "ask", id: "Q1", status: "superseded", at: new Date().toISOString(), text: "这一步要不要继续做"},
    {type: "answer", qid: "Q1", status: "new", text: "继续", at: new Date().toISOString()},
  ]);

  const res = AnswerService.of().answerQuestion(root, "Q1", {choice: "停下"});
  assert.strictEqual(res.ok, false, "已关闭的问题不再接受答复");

  let calls = 0;
  const restore = stubJudge(async () => {
    calls += 1;
    return {outcome: "instruct", why: "", fallback: false};
  });
  try {
    await AnswerService.of().applyPending(root, () => {});
    assert.strictEqual(calls, 0, "已关闭问题的答复不判定");
  } finally {
    restore();
  }
  assert.strictEqual(events(root, "answer_dropped")[0].reason, "ask_closed");
});

test("问题随派单消失而关闭：sweep 仅关闭无所属派单的问题", () => {
  const root = sandbox();
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "qa.jsonl"), [
    {type: "ask", id: "Q1", status: "open", at: new Date().toISOString(), text: "派单没了", dispatch: "D-9"},
    {type: "ask", id: "Q2", status: "open", at: new Date().toISOString(), text: "派单还在", dispatch: "D-1"},
    {type: "ask", id: "Q3", status: "open", at: new Date().toISOString(), text: "全局问题"},
  ]);
  seedDispatch(root);

  const closed = AskLifecycleService.of().sweep(root, () => {});
  assert.strictEqual(closed, 1);
  assert.deepStrictEqual(
    InboxModel.of().openInboxAsks(root).map((a) => a.id),
    ["Q2", "Q3"],
    "仍在记录的问题与全局问题不受影响",
  );
});

test("已完成或已取消派单上的残留问题随结案关闭，失败重试仍保留", () => {
  const root = sandbox();
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "qa.jsonl"), [
    {type: "ask", id: "Q-DONE", status: "open", at: new Date().toISOString(), text: "已完成旧单的问题", dispatch: "D-DONE"},
    {type: "ask", id: "Q-CANCELED", status: "open", at: new Date().toISOString(), text: "已取消旧单的问题", dispatch: "D-CANCELED"},
    {type: "ask", id: "Q-FAILED", status: "open", at: new Date().toISOString(), text: "失败待重试的问题", dispatch: "D-FAILED"},
    {type: "ask", id: "Q-OPEN", status: "open", at: new Date().toISOString(), text: "进行中的问题", dispatch: "D-OPEN"},
    {type: "answer", qid: "Q-DONE", status: "new", text: "迟到答复", at: new Date().toISOString()},
  ]);
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"), [
    {id: "D-DONE", status: "done", lineage: "D-DONE", at: new Date().toISOString()},
    {id: "D-CANCELED", status: "canceled", lineage: "D-CANCELED", at: new Date().toISOString()},
    {id: "D-FAILED", status: "failed", lineage: "D-FAILED", at: new Date().toISOString()},
    {id: "D-OPEN", status: "claimed", lineage: "D-OPEN", at: new Date().toISOString()},
  ]);

  const closed = AskLifecycleService.of().sweepSettled(root, () => {});
  assert.equal(closed, 2);
  assert.deepStrictEqual(
    InboxModel.of().openInboxAsks(root).map((a) => a.id).sort(),
    ["Q-FAILED", "Q-OPEN"],
  );
  assert.deepStrictEqual(AskAnswerRules.of().pendingOf(InboxModel.of().readInbox(root).rows), []);
});

test("清空全部任务：问题与未落地答复一并结束", () => {
  const root = sandbox();
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "qa.jsonl"), [
    {type: "ask", id: "Q1", status: "open", at: new Date().toISOString(), text: "派单上的问题", dispatch: "D-1"},
    {type: "ask", id: "Q2", status: "open", at: new Date().toISOString(), text: "监工自己的问题"},
    {type: "answer", qid: "Q1", status: "new", text: "继续", at: new Date().toISOString()},
  ]);

  const closed = AskLifecycleService.of().closeAll(root, "看板清空：任务已清空");
  assert.strictEqual(closed, 2);
  assert.strictEqual(InboxModel.of().openInboxAsks(root).length, 0);
  assert.deepStrictEqual(AskAnswerRules.of().pendingOf(InboxModel.of().readInbox(root).rows), [], "未落地答复一并作废");
});

test("落地阶段无需派单即可处理答复", async () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root);
  AnswerService.of().answerQuestion(root, "Q1", {choice: "继续"});

  let calls = 0;
  const restore = stubJudge(async () => {
    calls += 1;
    return {outcome: "instruct", why: "", fallback: false};
  });
  try {
    await LandingPhase.entry.run({rt: {root, detail: () => {}}, tick: 0});
    // applyPending 在后台执行，待其执行完毕后再断言。
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(calls, 1, "待命前仍须完成答复判定");
  } finally {
    restore();
  }
  assert.strictEqual(DispatchReadsModel.of().readDispatches(root).length, 1);
});



test("换会话只关闭无归属的问题：派单与分片上的问题保留", () => {
  const root = sandbox();
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "qa.jsonl"), [
    {type: "ask", id: "Q1", status: "open", at: new Date().toISOString(), text: "上一代的全局提问"},
    {type: "ask", id: "Q2", status: "open", at: new Date().toISOString(), text: "派单上的提问", dispatch: "D-1"},
    {type: "ask", id: "Q3", status: "open", at: new Date().toISOString(), text: "分片上的提问", shard: "s1"},
  ]);
  seedDispatch(root);

  const closed = AskLifecycleService.of().closeStandalone(root, "session_rotated");
  assert.strictEqual(closed, 1);
  assert.deepStrictEqual(InboxModel.of().openInboxAsks(root).map((a) => a.id), ["Q2", "Q3"]);
  assert.strictEqual(events(root, "asks_closed")[0].reason, "session_rotated");
});

test("提问前复核：登记后先挂起，通过复核才交给用户", async () => {
  const root = sandbox();
  const id = InboxModel.of().appendAsk(root, {question: "补派做到什么结果就算完成", detail: "上一问补派仍未完成", by: "supervisor"});
  assert.strictEqual(InboxModel.of().readInbox(root).rows.find((r) => r.id === id).gate, "pending");
  assert.deepStrictEqual(InboxService.of().userAsks(root).map((a) => a.id), [], "复核前不展示");

  const restore = stubBrain(async () => ({actions: [{name: "ask", arg: "补派口径未定，决定是否继续补派"}], raw: "", fallback: false}));
  try {
    InboxService.of().reviewPending(root, () => {});
    await settled();
  } finally {
    restore();
  }

  const row = InboxModel.of().readInbox(root).rows.find((r) => r.id === id);
  assert.strictEqual(row.gate, "passed");
  assert.strictEqual(row.background, "补派口径未定，决定是否继续补派", "复核给出的背景落库");
  assert.deepStrictEqual(InboxService.of().userAsks(root).map((a) => a.id), [id]);
});

test("提问前复核：判定过期的问题直接关闭，理由留在事件里", async () => {
  const root = sandbox();
  const id = InboxModel.of().appendAsk(root, {question: "补派做到什么结果就算完成", by: "supervisor"});

  const restore = stubBrain(async () => ({actions: [{name: "drop", arg: "文案修正早已结案，与当前任务无关"}], raw: "", fallback: false}));
  try {
    InboxService.of().reviewPending(root, () => {});
    await settled();
  } finally {
    restore();
  }

  const row = InboxModel.of().readInbox(root).rows.find((r) => r.id === id);
  assert.strictEqual(row.status, "superseded");
  assert.strictEqual(row.closed_reason, "stale_before_ask");
  assert.match(events(root, "ask_dropped")[0].why, /早已结案/);
  assert.deepStrictEqual(InboxService.of().userAsks(root), []);
});

test("提问前复核：通道没给出结论时放行", async () => {
  const root = sandbox();
  const id = InboxModel.of().appendAsk(root, {question: "补派做到什么结果就算完成", by: "supervisor"});

  const restore = stubBrain(async () => ({actions: [], raw: "", fallback: true, error: "通道不可用"}));
  try {
    InboxService.of().reviewPending(root, () => {});
    await settled();
  } finally {
    restore();
  }

  assert.strictEqual(InboxModel.of().readInbox(root).rows.find((r) => r.id === id).gate, "passed");
  assert.deepStrictEqual(InboxService.of().userAsks(root).map((a) => a.id), [id], "放行后才展示");
  assert.match(String(events(root, "ask_gate_passed")[0].note), /通道不可用/);
});

test("提问前复核：带派单的问题不参与复核，直接给用户", () => {
  const root = sandbox();
  seedDispatch(root);
  const id = InboxModel.of().appendAsk(root, {question: "这个文件读不到，怎么办", dispatch: "D-1", shard: "s1"});

  assert.strictEqual(InboxModel.of().readInbox(root).rows.find((r) => r.id === id).gate, undefined);
  assert.deepStrictEqual(InboxService.of().userAsks(root).map((a) => a.id), [id]);
});
