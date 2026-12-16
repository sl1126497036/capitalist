/**
 * 用户答复的完整链路：答复只落盘，结论由判定层给出，再按结论结束派单、送达工作进程或再问一句。
 *
 * 判据：
 *  - 写入答复时不碰派单：不重开、不投递、不解除挂起——判定还要几十秒，这期间放开派单会被重新拉起，
 *    答复就落到一个本不该存在的进程上；
 *  - 结论为放弃时结束派单，不留下任何会再启动的派单；
 *  - 结论为送达时按原路径重开派单，答复作为投递记录写进原派生链；
 *  - 判定通道不可用时按送达处理，答复总得落到某一步。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {AnswerService} = require("../dist/service/loop/AnswerService.js");
const {AskHoldService} = require("../dist/service/loop/AskHoldService.js");
const {TriageService} = require("../dist/service/judge/TriageService.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {AskAnswerRules} = require("../dist/domain/ask/AskAnswerRules.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const DIRS = ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ask-answer-"));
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
      dispatch: "D-1",
      ...extra,
    },
  ]);
}

function seedDispatch(root, extra = {}) {
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "dispatch.jsonl"), [
    {
      id: "D-1",
      at: new Date(Date.now() - 60_000).toISOString(),
      status: "failed",
      action: "把这一节补完",
      title: "补完这一节",
      shard: "s1",
      lineage: "D-1",
      ...extra,
    },
  ]);
}

// 判定通道要调模型，用例里按结论直接替换；返回还原函数。
function stubJudge(impl) {
  const svc = TriageService.of();
  const prev = svc.judgeAnswer;
  svc.judgeAnswer = impl;
  return () => {
    svc.judgeAnswer = prev;
  };
}

function events(root, name) {
  return JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)).filter((e) => String(e.event) === name);
}

function directs(root) {
  return JsonFileUtils.of().readJsonl(join(root, ".capitalist", "ledger", "direct.jsonl"));
}

test("用户答复只落盘：不重开派单、不投递，答复进入待落地", () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root);

  const res = AnswerService.of().answerQuestion(root, "Q1", {choice: "继续", text: "按原方案补完"});
  assert.strictEqual(res.ok, true, res.why);
  assert.strictEqual(res.pending, true, "答复进入判定，尚未落地");
  assert.strictEqual(res.resumed, "", "还没有送达任何派单");

  const rows = DispatchReadsModel.of().readDispatches(root);
  assert.strictEqual(rows.length, 1, "不得重开派单");
  assert.strictEqual(rows[0].status, "failed", "派单状态不被答复改动");
  assert.strictEqual(directs(root).length, 0, "不得投递到工作进程");

  const answers = InboxModel.of().readInbox(root).rows.filter((r) => r.type === "answer");
  assert.strictEqual(answers.length, 1);
  assert.strictEqual(answers[0].by, "user");
  assert.match(String(answers[0].text), /继续/);
  assert.match(String(answers[0].text), /按原方案补完/);

  assert.deepStrictEqual(AskAnswerRules.of().pendingOf(InboxModel.of().readInbox(root).rows).map((a) => a.qid), ["Q1"]);
  assert.strictEqual(events(root, "ask_answered")[0].pending, true);
});

test("结论为放弃：结束派单，不再重开", async () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root, {status: "open"});
  const restore = stubJudge(async () => ({outcome: "discard", why: "用户不要这件事了", fallback: false}));
  try {
    AnswerService.of().answerQuestion(root, "Q1", {choice: "停下"});
    await AnswerService.of().applyPending(root, () => {});

    const rows = DispatchReadsModel.of().readDispatches(root);
    assert.strictEqual(rows.length, 1, "不得重开派单");
    assert.strictEqual(rows[0].status, "canceled", "派单应结束");

    const answer = InboxModel.of().readInbox(root).rows.find((r) => r.type === "answer");
    assert.strictEqual(answer.outcome, "discard", "结论写在答复行上");
    assert.ok(answer.applied_at, "落地时间已写");
    assert.deepStrictEqual(AskAnswerRules.of().pendingOf(InboxModel.of().readInbox(root).rows), [], "已落地的答复不再重复处理");

    const judged = events(root, "answer_judged");
    assert.strictEqual(judged.length, 1);
    assert.strictEqual(judged[0].outcome, "discard");
    assert.strictEqual(directs(root).length, 0, "放弃不向工作进程投递");
  } finally {
    restore();
  }
});

test("结论为送达：按原路径重开派单，答复写进投递记录", async () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root);
  const restore = stubJudge(async () => ({outcome: "instruct", why: "答复是可执行的要求", fallback: false}));
  try {
    AnswerService.of().answerQuestion(root, "Q1", {choice: "继续", text: "按原方案补完"});
    await AnswerService.of().applyPending(root, () => {});

    const rows = DispatchReadsModel.of().readDispatches(root);
    const fresh = rows.find((d) => d.status === "open" && d.id !== "D-1");
    assert.ok(fresh, "已结束的派单应重开一张派单");
    assert.strictEqual(fresh.lineage, "D-1", "新派单沿用原派生链");

    const out = directs(root);
    assert.strictEqual(out.length, 1, "答复作为投递记录写入");
    assert.match(String(out[0].text), /继续/);
    assert.deepStrictEqual(AskAnswerRules.of().pendingOf(InboxModel.of().readInbox(root).rows), []);
  } finally {
    restore();
  }
});

test("判定通道不可用：按送达处理，答复不丢", async () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root);
  const restore = stubJudge(async () => ({outcome: null, why: "", fallback: true, error: "通道不可用"}));
  try {
    AnswerService.of().answerQuestion(root, "Q1", {choice: "继续"});
    await AnswerService.of().applyPending(root, () => {});

    assert.strictEqual(directs(root).length, 1, "兜底为送达，不把答复丢掉");
    assert.strictEqual(events(root, "answer_fallback").length, 1, "回退原因留痕");
    const answer = InboxModel.of().readInbox(root).rows.find((r) => r.type === "answer");
    assert.strictEqual(answer.outcome, "instruct");
  } finally {
    restore();
  }
});

test("追问到上限：不再追问，按送达落地", async () => {
  const root = sandbox();
  // 第二问的答复：wait_round 已到 2，再问只是换个说法问同一件事。
  seedAsk(root, {wait_round: 2});
  seedDispatch(root);
  const restore = stubJudge(async (input) => ({
    outcome: "wait",
    why: `还要问清 ${input.answer}`,
    ask: {question: "具体指哪一处", options: ["左栏", "右栏"]},
    fallback: false,
  }));
  try {
    AnswerService.of().answerQuestion(root, "Q1", {choice: "继续"});
    await AnswerService.of().applyPending(root, () => {});

    assert.strictEqual(InboxModel.of().openInboxAsks(root).length, 0, "不得再登记问题");
    assert.strictEqual(directs(root).length, 1, "按送达落地");
    assert.strictEqual(events(root, "answer_asked_again").length, 0);
  } finally {
    restore();
  }
});

test("结论为继续追问：登记新问题并带上追问轮次", async () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root, {status: "open"});
  const restore = stubJudge(async () => ({
    outcome: "wait",
    why: "答复没说是哪一处",
    ask: {question: "具体指哪一处", options: ["左栏", "右栏"]},
    fallback: false,
  }));
  try {
    AnswerService.of().answerQuestion(root, "Q1", {text: "那儿再改改"});
    await AnswerService.of().applyPending(root, () => {});

    const next = InboxModel.of().openInboxAsks(root);
    assert.strictEqual(next.length, 1, "登记一条新问题");
    assert.strictEqual(next[0].text, "具体指哪一处");
    assert.deepStrictEqual(next[0].options, ["左栏", "右栏"]);
    assert.strictEqual(next[0].dispatch, "D-1", "新问题仍挂在同一条派单");
    assert.strictEqual(next[0].wait_round, 1, "追问轮次从 1 起");
    assert.strictEqual(directs(root).length, 0, "追问期间不投递");
  } finally {
    restore();
  }
});

test("提问后退出的派单答复后原地续接，不重开也不写唤醒事件", async () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root, {status: "claimed", worker: "W1"});
  assert.equal(AskHoldService.of().holdWaitingDispatch(root, "D-1", "Q1"), true);

  const restore = stubJudge(async () => ({outcome: "instruct", why: "答复是可执行要求", fallback: false}));
  try {
    AnswerService.of().answerQuestion(root, "Q1", {text: "按这个方案继续"});
    await AnswerService.of().applyPending(root, () => {});

    const rows = DispatchReadsModel.of().readDispatches(root);
    assert.equal(rows.length, 1, "不得新建派单");
    assert.equal(rows[0].id, "D-1");
    assert.equal(rows[0].status, "open", "答复后回到排队，由原会话领取");
    assert.equal(rows[0].paused_reason, undefined);
    assert.equal(rows[0].slot_held, undefined);
    assert.equal(rows[0].silent_start, true, "下一次启动按提问续接处理，不显示唤起痕迹");
    assert.equal(directs(root).length, 1, "答复写入原派单的投递记录");

    const ledger = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root));
    for (const name of ["dispatch_failed", "dispatch_retry", "dispatch_reaped", "dispatch_wake"]) {
      assert.equal(ledger.some((e) => e.event === name), false, `不应产生 ${name} 事件`);
    }
  } finally {
    restore();
  }
});

test("提问后继续追问时，原派单延续等待标记和名额", async () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root, {status: "claimed", worker: "W1"});
  AskHoldService.of().holdWaitingDispatch(root, "D-1", "Q1");

  const restore = stubJudge(async () => ({
    outcome: "wait",
    why: "还需要确认具体位置",
    ask: {question: "具体改哪一处", options: ["左栏", "右栏"]},
    fallback: false,
  }));
  try {
    AnswerService.of().answerQuestion(root, "Q1", {text: "再看看"});
    await AnswerService.of().applyPending(root, () => {});

    const next = InboxModel.of().openInboxAsks(root)[0];
    const row = DispatchReadsModel.of().readDispatches(root)[0];
    assert.equal(next.dispatch, "D-1");
    assert.equal(row.status, "open");
    assert.equal(row.paused_reason, `asked:${next.id}`);
    assert.equal(row.slot_held, true, "追问期间继续保留并发名额");
    assert.equal(directs(root).length, 0);
  } finally {
    restore();
  }
});

test("选项不在范围内：拒绝写入，问题保持未裁决", () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root);

  const res = AnswerService.of().answerQuestion(root, "Q1", {choice: "再想想"});
  assert.strictEqual(res.ok, false);
  assert.match(res.why, /选项/);
  assert.strictEqual(InboxModel.of().readInbox(root).rows.filter((r) => r.type === "answer").length, 0, "不写答复记录");
  assert.strictEqual(DispatchReadsModel.of().readDispatches(root).length, 1, "不动派单");
});

test("自由作答没有关联派单：答复按指令写进下一步", async () => {
  const root = sandbox();
  JsonFileUtils.of().writeJsonl(join(root, ".capitalist", "inbox", "qa.jsonl"), [
    {type: "ask", id: "Q2", status: "open", at: new Date().toISOString(), text: "整根要不要暂停"},
  ]);
  JsonFileUtils.of().writeJson(join(root, ".capitalist", "runtime", "state.json"), {
    rev: 1,
    policy: "safe",
    goal: "x",
    next_action: ""
  });
  const restore = stubJudge(async () => ({outcome: "instruct", why: "用户要求在下一步照做", fallback: false}));
  try {
    const res = AnswerService.of().answerQuestion(root, "Q2", {text: "先暂停"});
    assert.strictEqual(res.ok, true, res.why);
    await AnswerService.of().applyPending(root, () => {});

    const state = JSON.parse(readFileSync(join(root, ".capitalist", "runtime", "state.json"), "utf8"));
    assert.strictEqual(state.next_action, "先暂停", "答复写进下一步");
  } finally {
    restore();
  }
});

test("判定期间用户又答复一次：结论不写到新答复上", () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root);
  AnswerService.of().answerQuestion(root, "Q1", {choice: "继续"});
  AnswerService.of().answerQuestion(root, "Q1", {choice: "停下"});

  assert.strictEqual(
    InboxModel.of().markAnswerOutcome(root, "Q1", "discard", "继续"),
    false,
    "被取代的答复不再落地",
  );
  assert.strictEqual(InboxModel.of().markAnswerOutcome(root, "Q1", "discard", "停下"), true);
  assert.deepStrictEqual(
    AskAnswerRules.of().pendingOf(InboxModel.of().readInbox(root).rows),
    [],
    "只剩新答复，且已落地",
  );
});

test("选项不足两条：归一为自由作答，问题不因选项畸形被丢弃", () => {
  const root = sandbox();
  const id = InboxModel.of().appendAsk(root, {
    question: "这条要怎么办",
    kind: "choice",
    options: ["只有一个"],
    dispatch: "D-1",
  });
  const rows = InboxModel.of().readInbox(root).rows.filter((r) => r.id === id);
  assert.strictEqual(rows.length, 1, "记录未被判为畸形");
  assert.strictEqual(rows[0].kind, "question");
  assert.strictEqual(rows[0].options, undefined);
});

test("监工答复走快车道：写入即送达，不进判定", () => {
  const root = sandbox();
  seedAsk(root);
  seedDispatch(root);

  const res = AnswerService.of().answerQuestion(root, "Q1", {choice: "继续", by: "supervisor"});
  assert.strictEqual(res.ok, true, res.why);
  assert.ok(res.resumed, "当场送出");
  assert.deepStrictEqual(AskAnswerRules.of().pendingOf(InboxModel.of().readInbox(root).rows), [], "监工答复不排进判定");
  assert.strictEqual(directs(root).length, 1);
});
