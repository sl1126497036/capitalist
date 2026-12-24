/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 监工对话轮次快照：固化纯对话（无调度动作）路径的 SSE 帧序列与落盘结算记录。
 *
 * 编排函数不整对象快照：时间戳、消息编号、会话键是运行期可变值，断言时剔除；
 * 帧序、正文、结算 verdict 与回复字段逐字对照 golden。替身 CLI 回一段无动作行的固定正文。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {ChatTurnService} = require("../dist/service/board/chat/ChatTurnService.js");
const {MsgViewService} = require("../dist/service/board/message/MsgViewService.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DirectivesModel} = require("../dist/model/dispatch/DirectivesModel.js");
const GOLDEN = JSON.parse(readFileSync(join(__dirname, "fixtures", "chat-turn.golden.json"), "utf8"));

/** 替身 CLI：推一段固定正文增量，再补一条空 result 行收尾。 */
function fakeCli(dir, reply) {
  const file = join(dir, "fake-chat-cli.cjs");
  const frame = JSON.stringify({
    type: "stream_event",
    event: {type: "content_block_delta", delta: {type: "text_delta", text: reply}},
  });
  writeFileSync(
    file,
    [
      `process.stdout.write(${JSON.stringify(frame)}+"\\n");`,
      'process.stdout.write(JSON.stringify({type:"result",result:{}})+"\\n");',
    ].join("\n"),
    "utf8",
  );
  return file;
}

/** 临时替换环境变量，退出时还原。 */
async function withEnv(patch, fn) {
  const saved = {};
  for (const key of Object.keys(patch)) {
    saved[key] = process.env[key];
    if (patch[key] === undefined) delete process.env[key];
    else process.env[key] = patch[key];
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

/**
 * 帧里的运行期值只留位置：状态帧带下来的回复编号、完成帧带下来的指令与派单编号，
 * 每次运行都会重新生成，逐字对照时换成占位符；其余字段照原样比对。
 */
function frameOf(f) {
  if (f.kind === "accepted") {
    // 用户消息编号每次运行重新生成，只固定“首帧回传编号”这一协议行为。
    return f.id ? {kind: "accepted", id: "<msg>"} : {kind: "accepted"};
  }
  if (f.kind === "status") {
    const {reply, ...rest} = f;
    return reply ? {...rest, reply: "<reply>"} : rest;
  }
  if (f.kind !== "done") return f;
  return f.directive ? {...f, directive: "<directive>"} : f;
}

/** 落盘事件只保留与行为相关的固定字段，剔除时间戳、编号、会话键等运行期值。 */
function projectEvent(e) {
  switch (e.event ?? e.kind) {
    case "supervisor_chat_ask":
      return {event: e.event, text: e.text, thread: e.thread, from: e.from, atts: e.atts};
    case "supervisor_direct_inject":
      return {event: e.event, action: e.action, arg: e.arg, text: e.text, rejected: e.rejected};
    case "chat_settled":
      return {
        event: e.event,
        verdict: e.verdict,
        ...(e.thread ? {thread: e.thread} : {}),
        ...(e.action ? {action: e.action} : {}),
        ...(e.error ? {error: e.error} : {}),
      };
    case "direct_inject":
      return {
        event: e.event,
        text: e.text,
        thread: e.thread,
        ...(e.shard ? {shard: e.shard} : {}),
        ...(e.target ? {target: e.target} : {}),
        ...(e.quote ? {quote: e.quote} : {}),
        ...(e.quote_text ? {quote_text: e.quote_text} : {}),
      };
    case "supervisor_reply":
      return {
        event: e.event,
        ask: e.ask,
        reply: e.reply,
        want: e.want,
        applied: e.applied,
        thread: e.thread,
        from: e.from,
        ...(e.preempted ? {preempted: true} : {}),
      };
    default:
      return null;
  }
}

/** 指令记录记录只守动作与去向，剔除编号、时间戳与消息号等运行期值。 */
function projectDirective(d) {
  return {
    action: d.action,
    arg: d.arg,
    consumed: d.consumed === true,
    confirm: d.confirm === true,
    via: d.via ?? "",
    atts: d.atts ?? [],
  };
}

/** 工作进程插话记录（`direct.jsonl`）：只守去向与正文，消息号只断言存在。 */
function projectWorkerDirective(d) {
  return {
    text: d.text,
    ...(d.thread ? {thread: d.thread} : {}),
    ...(d.lane ? {lane: d.lane} : {}),
    ...(d.shard ? {shard: d.shard} : {}),
    ...(d.target ? {target: d.target} : {}),
    ...(d.via ? {via: d.via} : {}),
    ...(d.quote ? {quote: d.quote} : {}),
    ...(d.quote_text ? {quote_text: d.quote_text} : {}),
    consumed: d.consumed === true,
    hasMsgId: typeof d.msg_id === "string" && d.msg_id.length > 0,
  };
}

/** 造一张进行中派单；带 worker 时同时登记运行中的工作进程，构成“执行中”线程。 */
function seedInFlight(root, opts) {
  const now = new Date().toISOString();
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-1", at: now, stage: "S0", shard: opts.shard, action: "做掉这张单",
    status: opts.claimed ? "claimed" : "open", lineage: "D-1",
    ...(opts.claimed ? {worker: "W-1"} : {}),
  });
  if (!opts.claimed) return;
  WorkersModel.of().saveWorker(root, {
    id: "W-1", host: "generic", pid: process.pid, session: "1-W-1",
    dispatch: "D-1", shard: opts.shard, stage: "S0",
    started_at: now, heartbeat_at: now, heartbeat_ts: Date.now() / 1000,
    status: "running", log: "", ai_session: "sess-1",
  });
}

test("纯对话：帧序列与落盘结算与 golden 逐字一致", async () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-chat-turn-"));
  const golden = GOLDEN.plain;
  const frames = [];
  let heads = 0;
  let ends = 0;
  const sink = {head: () => heads++, data: (o) => frames.push(o), end: () => ends++};

  try {
    RootInitModel.of().createTaskRoot({target: "对话快照", policySpec: "minimal", root});
    const cli = fakeCli(root, golden.reply);
    await withEnv({CAPITALIST_WORKER_BIN: cli}, async () => {
      await ChatTurnService.of().runChatTurn(
        {root, body: {text: golden.question, thread: "", via: ""}},
        sink,
        new AbortController().signal,
      );
    });

    assert.equal(heads, 1, "首帧前只写一次响应头");
    assert.equal(ends, 1, "收尾只结束一次");
    assert.deepEqual(frames.map(frameOf), golden.frames, "SSE 帧序列逐字一致");

    const events = existsSync(LedgerModel.of().eventsPath(root)) ? JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)) : [];
    const projected = events.map(projectEvent).filter(Boolean);
    assert.deepEqual(projected, golden.events, "落盘结算记录逐字一致");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("动作下发：dispatch 入队的帧序列、结算与指令记录与 golden 一致", async () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-chat-turn-"));
  const golden = GOLDEN.dispatch;
  const frames = [];
  let heads = 0;
  let ends = 0;
  const sink = {head: () => heads++, data: (o) => frames.push(o), end: () => ends++};

  try {
    RootInitModel.of().createTaskRoot({target: "动作快照", policySpec: "minimal", root});
    const cli = fakeCli(root, golden.reply);
    await withEnv({CAPITALIST_WORKER_BIN: cli}, async () => {
      await ChatTurnService.of().runChatTurn(
        {root, body: {text: golden.question, thread: "", via: ""}},
        sink,
        new AbortController().signal,
      );
    });

    assert.equal(heads, 1, "首帧前只写一次响应头");
    assert.equal(ends, 1, "收尾只结束一次");

    const statusFrames = frames.filter((f) => f.kind === "status");
    const doneFrames = frames.filter((f) => f.kind === "done");
    const streamed = frames.filter((f) => f.kind === "text").map((f) => f.text).join("");
    assert.equal(statusFrames.length, 1, "只推一帧思考状态");
    assert.equal(statusFrames[0].text, "正在思考", "状态文案一致");
    assert.equal(streamed, MsgViewService.of().stripControlLines(golden.reply), "流式增量拼接后等于去控制行的正文");
    assert.equal(doneFrames.length, 1, "只收尾一帧");
    assert.deepEqual(doneFrames.map(frameOf), [golden.done], "收尾帧逐字一致");

    const events = existsSync(LedgerModel.of().eventsPath(root)) ? JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)) : [];
    const projected = events.map(projectEvent).filter(Boolean);
    assert.deepEqual(projected, golden.events, "落盘结算记录逐字一致");

    const directives = DirectService.of().listSupervisorDirectives(root).map(projectDirective);
    assert.deepEqual(directives, golden.directives, "指令记录逐字一致");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("下一步要求：set-next 入队的帧序列、结算与指令记录与 golden 一致", async () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-chat-turn-"));
  const golden = GOLDEN.next;
  const frames = [];
  let heads = 0;
  let ends = 0;
  const sink = {head: () => heads++, data: (o) => frames.push(o), end: () => ends++};

  try {
    RootInitModel.of().createTaskRoot({target: "下一步快照", policySpec: "minimal", root});
    const cli = fakeCli(root, golden.reply);
    await withEnv({CAPITALIST_WORKER_BIN: cli}, async () => {
      await ChatTurnService.of().runChatTurn(
        {root, body: {text: golden.question, thread: "", via: ""}},
        sink,
        new AbortController().signal,
      );
    });

    assert.equal(heads, 1, "首帧前只写一次响应头");
    assert.equal(ends, 1, "收尾只结束一次");

    const statusFrames = frames.filter((f) => f.kind === "status");
    const doneFrames = frames.filter((f) => f.kind === "done");
    const streamed = frames.filter((f) => f.kind === "text").map((f) => f.text).join("");
    assert.equal(statusFrames.length, 1, "只推一帧思考状态");
    assert.equal(statusFrames[0].text, "正在思考", "状态文案一致");
    assert.equal(streamed, MsgViewService.of().stripControlLines(golden.reply), "流式增量拼接后等于去控制行的正文");
    assert.equal(doneFrames.length, 1, "只收尾一帧");
    assert.deepEqual(doneFrames.map(frameOf), [golden.done], "收尾帧逐字一致");

    const events = existsSync(LedgerModel.of().eventsPath(root)) ? JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)) : [];
    const projected = events.map(projectEvent).filter(Boolean);
    assert.deepEqual(projected, golden.events, "落盘结算记录逐字一致");

    const directives = DirectService.of().listSupervisorDirectives(root).map(projectDirective);
    assert.deepEqual(directives, golden.directives, "指令记录逐字一致");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("抢占：已中止信号按打断收尾，帧序列与结算与 golden 一致", async () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-chat-turn-"));
  const golden = GOLDEN.preempt;
  const frames = [];
  let heads = 0;
  let ends = 0;
  const sink = {head: () => heads++, data: (o) => frames.push(o), end: () => ends++};
  const ac = new AbortController();
  ac.abort();

  try {
    RootInitModel.of().createTaskRoot({target: "抢占快照", policySpec: "minimal", root});
    const cli = fakeCli(root, "");
    await withEnv({CAPITALIST_WORKER_BIN: cli}, async () => {
      await ChatTurnService.of().runChatTurn(
        {root, body: {text: golden.question, thread: "", via: ""}},
        sink,
        ac.signal,
      );
    });

    assert.equal(heads, 1, "首帧前只写一次响应头");
    assert.equal(ends, 1, "收尾只结束一次");
    assert.deepEqual(frames.map(frameOf), golden.frames, "帧序列逐字一致");

    const events = existsSync(LedgerModel.of().eventsPath(root)) ? JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)) : [];
    const projected = events.map(projectEvent).filter(Boolean);
    assert.deepEqual(projected, golden.events, "落盘结算记录逐字一致");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("工作进程续接会话：已结束派单在原会话回复，帧序列与结算与 golden 一致", async () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-chat-turn-"));
  const golden = GOLDEN.workerResume;
  const frames = [];
  let heads = 0;
  let ends = 0;
  const sink = {head: () => heads++, data: (o) => frames.push(o), end: () => ends++};

  try {
    RootInitModel.of().createTaskRoot({target: "续接快照", policySpec: "minimal", root});
    const now = new Date().toISOString();
    DispatchWriteModel.of().appendDispatch(root, {
      id: "D-1", at: now, stage: "S0", shard: golden.thread, action: "做掉这张单",
      status: "done", worker: "W-1", lineage: "D-1",
    });
    WorkersModel.of().saveWorker(root, {
      id: "W-1", host: "generic", pid: process.pid, session: "1-W-1",
      dispatch: "D-1", shard: golden.thread, stage: "S0",
      started_at: now, heartbeat_at: now, heartbeat_ts: Date.now() / 1000,
      status: "exited", log: "", ai_session: "sess-1",
    });

    const cli = fakeCli(root, golden.reply);
    await withEnv({CAPITALIST_WORKER_BIN: cli}, async () => {
      await ChatTurnService.of().runChatTurn(
        {root, body: {text: golden.question, thread: golden.thread, via: ""}},
        sink,
        new AbortController().signal,
      );
    });

    assert.equal(heads, 1, "首帧前只写一次响应头");
    assert.equal(ends, 1, "收尾只结束一次");
    assert.deepEqual(frames.map(frameOf), golden.frames, "帧序列逐字一致");

    const events = existsSync(LedgerModel.of().eventsPath(root)) ? JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)) : [];
    const projected = events.map(projectEvent).filter(Boolean);
    assert.deepEqual(projected, golden.events, "落盘结算记录逐字一致");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("额度耗尽：通道失败按 error 帧收尾，帧序列与结算与 golden 一致", async () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-chat-turn-"));
  const golden = GOLDEN.quota;
  const frames = [];
  let heads = 0;
  let ends = 0;
  const sink = {head: () => heads++, data: (o) => frames.push(o), end: () => ends++};

  try {
    RootInitModel.of().createTaskRoot({target: "额度快照", policySpec: "minimal", root});
    /* 替身只回一条带 quota 分类的 result 行：上游拒绝，无正文增量。 */
    const cli = join(root, "fake-quota.cjs");
    const result = JSON.stringify({type: "result", errors_info: [{category: "quota", details: "credits exhausted"}]});
    writeFileSync(cli, `process.stdout.write(${JSON.stringify(result)}+"\\n");`, "utf8");
    await withEnv({CAPITALIST_WORKER_BIN: cli}, async () => {
      await ChatTurnService.of().runChatTurn(
        {root, body: {text: golden.question, thread: "", via: ""}},
        sink,
        new AbortController().signal,
      );
    });

    assert.equal(heads, 1, "首帧前只写一次响应头");
    assert.equal(ends, 1, "收尾只结束一次");
    assert.deepEqual(frames.map(frameOf), golden.frames, "帧序列逐字一致");

    const events = existsSync(LedgerModel.of().eventsPath(root)) ? JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)) : [];
    const projected = events.map(projectEvent).filter(Boolean);
    assert.deepEqual(projected, golden.events, "落盘结算记录逐字一致");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

/**
 * 进行中登记切片：派单在跑或排队时，消息只进插话队列，不调模型。
 * 三个入口共用一条断言骨架：帧序列、落盘记录、插话记录的正文与去向。
 */
async function assertInFlightSay(goldenKey, seedOpts, body) {
  const root = mkdtempSync(join(tmpdir(), "capitalist-chat-turn-"));
  const golden = GOLDEN[goldenKey];
  const frames = [];
  let heads = 0;
  let ends = 0;
  const sink = {head: () => heads++, data: (o) => frames.push(o), end: () => ends++};

  try {
    RootInitModel.of().createTaskRoot({target: "在途快照", policySpec: "minimal", root});
    seedInFlight(root, seedOpts);
    await ChatTurnService.of().runChatTurn({root, body}, sink, new AbortController().signal);

    assert.equal(heads, 1, "首帧前只写一次响应头");
    assert.equal(ends, 1, "收尾只结束一次");
    assert.deepEqual(frames.map(frameOf), golden.frames, "帧序列逐字一致");

    const events = existsSync(LedgerModel.of().eventsPath(root)) ? JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)) : [];
    const projected = events.map(projectEvent).filter(Boolean);
    assert.deepEqual(projected, golden.events, "落盘结算记录逐字一致");
    /* 结算归属的派单号是夹具固定值，单独对照；projectEvent 中不含该字段，以免影响其他切片。 */
    const settled = events.find((e) => (e.event ?? e.kind) === "chat_settled");
    assert.equal(settled.dispatch, golden.dispatch, "结算记到目标派单上");

    const directives = DirectivesModel.of().listDirectives(root).map(projectWorkerDirective);
    assert.deepEqual(directives, golden.directives, "插话记录逐字一致");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
}

test("工作进程进行中登记：运行中的派单只写插话队列，帧与记录与 golden 一致", async () => {
  const golden = GOLDEN.workerSay;
  await assertInFlightSay(
    "workerSay", {shard: golden.thread, claimed: true},
    {text: golden.question, thread: golden.thread, via: ""},
  );
});

test("工作进程排队登记：排队中的派单启动后一并下发，帧与记录与 golden 一致", async () => {
  const golden = GOLDEN.workerSayQueued;
  await assertInFlightSay(
    "workerSayQueued", {shard: golden.thread, claimed: false},
    {text: golden.question, thread: golden.thread, via: ""},
  );
});

test("工作进程引用登记：带引用的补充要求写入被引用指令，帧与记录与 golden 一致", async () => {
  const golden = GOLDEN.workerSayQuote;
  await assertInFlightSay(
    "workerSayQuote", {shard: golden.thread, claimed: true},
    {text: golden.question, thread: golden.thread, via: "", quote: golden.quote, quote_text: golden.quote_text},
  );
});

test("批量追加：amend 逐条落指令的帧序列、结算与指令记录与 golden 一致", async () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-chat-turn-"));
  const golden = GOLDEN.amend;
  const frames = [];
  let heads = 0;
  let ends = 0;
  const sink = {head: () => heads++, data: (o) => frames.push(o), end: () => ends++};

  try {
    RootInitModel.of().createTaskRoot({target: "追加快照", policySpec: "minimal", root});
    const now = new Date().toISOString();
    DispatchWriteModel.of().appendDispatch(root, {
      id: "1-1", at: now, stage: "S0", shard: "ui", title: "设计稿：顶栏布局",
      action: "按设计稿改顶栏布局", status: "open",
    });
    DispatchWriteModel.of().appendDispatch(root, {
      id: "2-1", at: now, stage: "S0", shard: "data", title: "设计稿：数据表字段",
      action: "按设计稿补数据表字段", status: "open",
    });
    const cli = fakeCli(root, golden.reply);
    await withEnv({CAPITALIST_WORKER_BIN: cli}, async () => {
      await ChatTurnService.of().runChatTurn(
        {root, body: {text: golden.question, thread: "", via: ""}},
        sink,
        new AbortController().signal,
      );
    });

    assert.equal(heads, 1, "首帧前只写一次响应头");
    assert.equal(ends, 1, "收尾只结束一次");

    const statusFrames = frames.filter((f) => f.kind === "status");
    const doneFrames = frames.filter((f) => f.kind === "done");
    const streamed = frames.filter((f) => f.kind === "text").map((f) => f.text).join("");
    assert.equal(statusFrames.length, 1, "只推一帧思考状态");
    assert.equal(streamed, MsgViewService.of().stripControlLines(golden.reply), "流式增量拼接后等于去控制行的正文");
    assert.deepEqual(doneFrames.map(frameOf), [golden.done], "收尾帧逐字一致");

    const events = existsSync(LedgerModel.of().eventsPath(root)) ? JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)) : [];
    const projected = events.map(projectEvent).filter(Boolean);
    assert.deepEqual(projected, golden.events, "落盘记录逐字一致");
    const settled = events.find((e) => (e.event ?? e.kind) === "chat_settled");
    assert.equal(settled.dispatches.length, 2, "两处追加各写一条指令");

    const directives = DirectService.of().listSupervisorDirectives(root).map(projectDirective);
    assert.deepEqual(directives, golden.directives, "指令记录逐字一致");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("进行中登记失败：插话队列不可写时只答复登记失败，不调模型", async () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-chat-turn-"));
  const golden = GOLDEN.workerSayFail;
  const frames = [];
  let heads = 0;
  let ends = 0;
  const sink = {head: () => heads++, data: (o) => frames.push(o), end: () => ends++};

  try {
    RootInitModel.of().createTaskRoot({target: "登记失败快照", policySpec: "minimal", root});
    seedInFlight(root, {shard: golden.thread, claimed: true});
    /* 插话队列的位置先被一个目录占住：`say` 写入失败，返回“登记失败”回执。 */
    mkdirSync(join(root, ".capitalist", "ledger"), {recursive: true});
    mkdirSync(join(root, ".capitalist", "ledger", "direct.jsonl"));

    await ChatTurnService.of().runChatTurn(
      {root, body: {text: golden.question, thread: golden.thread, via: ""}},
      sink,
      new AbortController().signal,
    );

    assert.equal(heads, 1, "首帧前只写一次响应头");
    assert.equal(ends, 1, "收尾只结束一次");
    assert.deepEqual(frames.map(frameOf), golden.frames, "帧序列逐字一致");

    const events = existsSync(LedgerModel.of().eventsPath(root)) ? JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)) : [];
    const projected = events.map(projectEvent).filter(Boolean);
    assert.deepEqual(projected, golden.events, "落盘记录逐字一致");

    assert.deepEqual(DirectivesModel.of().listDirectives(root).map(projectWorkerDirective), golden.directives, "没有写入任何插话");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
