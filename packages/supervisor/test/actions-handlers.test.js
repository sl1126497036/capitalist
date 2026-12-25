/**
 * 19 个调度动作处理器的单元测试。
 *
 * 每个动作一段：直接调用 `dist/service/loop/actions/<name>.js` 导出的具名处理器，
 * 用沙箱任务根构造 `ActionContext`。断言覆盖“拒绝文案 / 成功回执 / 记录副作用”三项，
 * 回执文案按源码当前文案逐字固定：拆分仅调整位置，不改措辞。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {PauseModel} = require("../dist/model/record/PauseModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
const handlers = (name) => require(join(PKG, `dist/service/loop/actions/${name}.js`));

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-actions-"));
  RootInitModel.of().createTaskRoot({target: "动作处理器测试", policySpec: "minimal", root});
  return root;
}

function seed(root, extra) {
  const at = new Date().toISOString();
  DispatchWriteModel.of().appendDispatch(root, {
    at,
    stage: "S0",
    action: "做事",
    status: "open",
    ...extra,
  });
}

function ctxOf(root, action, arg, d = {}) {
  return {
    root,
    policy: {data: {}},
    out: () => {
    },
    state: TaskStateModel.of().load(root),
    action,
    arg,
    d: {action, arg, id: `${action || "unknown"}-directive`, ...d},
    detail: () => {
    },
  };
}

function rows(root) {
  return DispatchReadsModel.of().readDispatches(root);
}

test("pause-tasks：无待答问题时拒绝；有待答问题时仅暂停指定的其他任务", () => {
  const {PauseTasksAction} = handlers("PauseTasksAction");
  const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
  const root = sandbox();

  assert.equal(PauseTasksAction.of().run(ctxOf(root, "pause-tasks", "#2")).ok, false, "无待答问题时应拒绝");

  seed(root, {id: "1-1", shard: "a", lineage: "1-1", status: "reported"});
  seed(root, {id: "2-1", shard: "a", lineage: "2-1", status: "claimed"});
  seed(root, {id: "3-1", shard: "a", lineage: "3-1"});
  InboxModel.of().appendAsk(root, {question: "旧样式还留吗", shard: "a", dispatch: "1-1", by: "worker"});
  const ask = InboxModel.of().openInboxAsks(root)[0];

  const r = PauseTasksAction.of().run(ctxOf(root, "pause-tasks", "#2 #3"));
  assert.equal(r.ok, true, r.reason);
  assert.match(r.detail, /已暂停任务 #2、#3/, "答复应写明停止了哪些任务");

  const byId = new Map(rows(root).map((d) => [String(d.id), d]));
  assert.match(String(byId.get("2-1").paused_reason), new RegExp(`^asked:${ask.id}$`));
  assert.ok(byId.get("3-1").paused_at, "排队中的同任务派单也应冻结");
  assert.equal(byId.get("1-1").paused_at, undefined, "收到提问的派单由提问流程挂起，不再标记");
  assert.deepEqual(InboxModel.of().openInboxAsks(root)[0].pause_tasks, [1, 2, 3], "记录中应包含被提问任务与挂起范围");
});

test("pause：空档期也写入暂停标记；有未结派单时冻结并计数；重复点击时状态未变", () => {
  const {PauseAction} = handlers("PauseAction");
  const root = sandbox();

  assert.deepEqual(PauseAction.of().run(ctxOf(root, "pause", "")), {
    ok: true,
    reason: "",
    detail: "已暂停调度：当前无未结派单，之后新建的派单先以暂停态入列，恢复调度后才开始运行",
  });
  assert.ok(PauseModel.of().readPause(root), "空档期执行暂停同样要写暂停文件");

  assert.deepEqual(PauseAction.of().run(ctxOf(root, "pause", "")), {
    ok: true,
    reason: "",
    detail: "已在暂停调度，状态未变；新建派单仍先以暂停态入列",
  });

  seed(root, {id: "1-1", shard: "a", lineage: "1-1"});
  assert.deepEqual(PauseAction.of().run(ctxOf(root, "pause", "")), {
    ok: true,
    reason: "",
    detail: "已暂停调度：1 条未结派单已置为暂停中；运行中的进程将在下一轮停止，恢复后按原状态继续",
  });
});

test("resume：via=capitalist 时拒绝；未暂停返回 idle 提示；已暂停返回 had 提示", () => {
  const {ResumeAction} = handlers("ResumeAction");
  const {PauseAction} = handlers("PauseAction");

  const fresh = sandbox();
  assert.deepEqual(ResumeAction.of().run(ctxOf(fresh, "resume", "", {via: "capitalist"})), {
    ok: false,
    reason: "恢复派单须由用户操作：监工不能自行解除暂停，请在看板点“恢复调度”。",
    detail: "",
  });
  assert.deepEqual(ResumeAction.of().run(ctxOf(fresh, "resume", "", {via: "user"})), {
    ok: true,
    reason: "",
    detail: "未处于暂停状态，已置为恢复态",
  });

  const pausedRoot = sandbox();
  seed(pausedRoot, {id: "1-1", shard: "a", lineage: "1-1"});
  PauseAction.of().run(ctxOf(pausedRoot, "pause", ""));
  assert.deepEqual(ResumeAction.of().run(ctxOf(pausedRoot, "resume", "", {via: "user"})), {
    ok: true,
    reason: "",
    detail: "已恢复派单",
  });
  assert.equal(PauseModel.of().readPause(pausedRoot), null, "恢复后应清除暂停文件");
});

test("wake：缺派单编号 / 找不到 / 无法唤醒三条拒绝，成功时答复写明状态变化", () => {
  const {WakeAction} = handlers("WakeAction");
  const root = sandbox();

  assert.deepEqual(WakeAction.of().run(ctxOf(root, "wake", "")), {
    ok: false,
    reason: "wake 缺少派单编号：写成 wake #12",
    detail: "",
  });
  assert.deepEqual(WakeAction.of().run(ctxOf(root, "wake", "#7")), {
    ok: false,
    reason: "未找到派单“#7”：确认任务编号后重试",
    detail: "",
  });

  seed(root, {id: "1-1", shard: "a", lineage: "1-1", status: "done"});
  assert.deepEqual(WakeAction.of().run(ctxOf(root, "wake", "1-1")), {
    ok: false,
    reason: "派单 1-1 无法唤醒：已完成、已关闭或不在暂停状态",
    detail: "",
  });

  const pausedRoot = sandbox();
  seed(pausedRoot, {
    id: "2-1",
    shard: "a",
    lineage: "2-1",
    status: "failed",
    paused_at: new Date().toISOString(),
    paused_by: "user",
    paused_reason: "额度不足",
  });
  assert.deepEqual(WakeAction.of().run(ctxOf(pausedRoot, "wake", "2-1")), {
    ok: true,
    reason: "",
    detail: "failed 改为 open，下一轮参与调度",
  });
});

test("set-next：缺内容 / 超 500 字两条拒绝，成功时写 state.next_action", () => {
  const {SetNextAction} = handlers("SetNextAction");
  const root = sandbox();

  assert.deepEqual(SetNextAction.of().run(ctxOf(root, "set-next", "")), {
    ok: false,
    reason: "set-next 缺少内容：写成 set-next <一句话>",
    detail: "",
  });
  assert.deepEqual(SetNextAction.of().run(ctxOf(root, "set-next", "字".repeat(501))), {
    ok: false,
    reason: "set-next 内容过长（上限 500 字）",
    detail: "",
  });
  assert.deepEqual(SetNextAction.of().run(ctxOf(root, "set-next", "先跑一遍单测")), {
    ok: true,
    reason: "",
    detail: "下一步：先跑一遍单测",
  });
  assert.equal(TaskStateModel.of().load(root).next_action, "先跑一遍单测");
});

test("cancel：缺编号 / 找不到派单两条拒绝，成功取消并带 dispatch", () => {
  const {CancelAction} = handlers("CancelAction");
  const root = sandbox();

  assert.deepEqual(CancelAction.of().run(ctxOf(root, "cancel", "")), {
    ok: false,
    reason: "cancel 要写编号：`DO: cancel #<编号>`",
    detail: "",
  });
  assert.deepEqual(CancelAction.of().run(ctxOf(root, "cancel", "#9")), {
    ok: false,
    reason: "不存在 #9 派单（编号见【任务编号表】）",
    detail: "",
  });

  seed(root, {id: "1-1", shard: "a", lineage: "1-1"});
  assert.deepEqual(CancelAction.of().run(ctxOf(root, "cancel", "#1")), {
    ok: true,
    reason: "",
    detail: "已取消 #1，后续不再派发",
    dispatch: "1-1",
  });
  const row = rows(root)[0];
  assert.equal(String(row.status), "canceled");
  assert.equal(String(row.by), "user", "DO: cancel 记为用户取消");
});

test("cancel：编号存在但派单已结束，返回“已经结束”提示", () => {
  const {CancelAction} = handlers("CancelAction");
  const root = sandbox();
  seed(root, {id: "1-1", shard: "a", lineage: "1-1", status: "done"});
  assert.deepEqual(CancelAction.of().run(ctxOf(root, "cancel", "#1")), {
    ok: false,
    reason: "#1 已经结束（done），无需取消",
    detail: "",
  });
});

test("cancel：同一重试链旧派单残留的待确认问题一并关闭", () => {
  const {CancelAction} = handlers("CancelAction");
  const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
  const root = sandbox();

  seed(root, {id: "1-2", lineage: "1-1", status: "done"});
  seed(root, {id: "1-3", lineage: "1-1", status: "open"});
  InboxModel.of().appendAsk(root, {question: "旧尝试等待指令", dispatch: "1-2", by: "worker", to: "user"});
  InboxModel.of().appendAsk(root, {question: "本次取消的问题", dispatch: "1-3", by: "worker", to: "user"});

  const result = CancelAction.of().run(ctxOf(root, "cancel", "#1"));
  assert.equal(result.ok, true, result.reason);
  assert.equal(rows(root).find((d) => d.id === "1-3").status, "canceled");
  assert.deepEqual(InboxModel.of().openInboxAsks(root), []);

  const canceledEvent = JsonFileUtils.of()
    .readJsonl(LedgerModel.of().eventsPath(root))
    .find((e) => e.event === "dispatch_canceled" && e.dispatch === "1-3");
  assert.equal(canceledEvent.asks_closed, 2);
});

test("amend：缺内容 / 缺编号 / 无派单记录三条拒绝，成功追加到进行中派单", () => {
  const {AmendAction} = handlers("AmendAction");
  const root = sandbox();

  assert.deepEqual(AmendAction.of().run(ctxOf(root, "amend", "")), {
    ok: false,
    reason: "amend 缺少内容：写成 amend <补充或更正的要求>",
    detail: "",
  });
  assert.deepEqual(AmendAction.of().run(ctxOf(root, "amend", "补充说明")), {
    ok: false,
    reason: "这条追加缺少编号：正文前写 #编号（如 #1）",
    detail: "",
  });
  assert.deepEqual(AmendAction.of().run(ctxOf(root, "amend", "#9 补充说明")), {
    ok: false,
    reason: "#9 无派单记录：确认编号后重试，或新开派单",
    detail: "",
  });

  seed(root, {id: "1-1", shard: "a", lineage: "1-1"});
  const amended = AmendAction.of().run(ctxOf(root, "amend", "补一条要求", {target: "1-1"}));
  assert.equal(amended.ok, true);
  assert.equal(amended.dispatch, "1-1");
  assert.match(
    amended.detail,
    /^已追加到进行中派单( #\S+)?（尚未启动，启动时带入）；该进程收尾时用 --added 说明改动，复审按新规则验收$/,
    amended.detail,
  );
});

test("amend：正文编号指向其他派单时按越界拒绝", () => {
  const {AmendAction} = handlers("AmendAction");
  const root = sandbox();
  seed(root, {id: "1-1", shard: "a", lineage: "1-1"});
  seed(root, {id: "2-1", shard: "b", lineage: "2-1"});

  assert.deepEqual(AmendAction.of().run(ctxOf(root, "amend", "#2 改另一单", {target: "1-1"})), {
    ok: false,
    reason: "这条追加指向 #2，不属本次对话的派单 #1；会话内追加只能改当前派单",
    detail: "",
  });
});

test("dispatch：缺内容拒绝；暂停期照常建单并带暂停标记", () => {
  const {DispatchAction} = handlers("DispatchAction");
  const {PauseAction} = handlers("PauseAction");
  const root = sandbox();

  assert.deepEqual(DispatchAction.of().run(ctxOf(root, "dispatch", "")), {
    ok: false,
    reason: "dispatch 缺少任务内容：写成 dispatch <要做什么>",
    detail: "",
  });

  const pausedRoot = sandbox();
  seed(pausedRoot, {id: "1-1", shard: "a", lineage: "1-1"});
  PauseAction.of().run(ctxOf(pausedRoot, "pause", ""));
  const pausedRun = DispatchAction.of().run(ctxOf(pausedRoot, "dispatch", "暂停期建单"));
  assert.equal(pausedRun.ok, true, "暂停仅停止执行，不停止建单");
  const pausedRow = rows(pausedRoot).find((x) => x.id === pausedRun.dispatch);
  assert.equal(String(pausedRow.status), "open");
  assert.ok(pausedRow.paused_at, "暂停期建立的派单应带暂停标记");
  assert.ok(String(pausedRow.paused_reason || "").length > 0, "暂停原因应写入记录");
  assert.match(pausedRun.detail, /｜调度暂停中：已入队，恢复调度后执行$/, "答复不应写“本轮拉起进程”");

  const r = DispatchAction.of().run(ctxOf(root, "dispatch", "做事内容"));
  assert.equal(r.ok, true);
  assert.equal(r.urgent, undefined, "常规 dispatch 不写插队标记，插队由 queue/promote 表达");
  assert.ok(r.dispatch, "答复应包含新建的派单 id");
  assert.match(r.detail, /^已入队 /, r.detail);
  assert.match(r.detail, /：做事内容｜/, r.detail);
  assert.equal(String(rows(root).find((x) => x.id === r.dispatch).status), "open");
});

test("diagnose：缺内容拒绝；成功建诊断单不占并发名额", () => {
  const {DiagnoseAction} = handlers("DiagnoseAction");
  const root = sandbox();

  assert.deepEqual(DiagnoseAction.of().run(ctxOf(root, "diagnose", "")), {
    ok: false,
    reason: "diagnose 缺少内容：写成 diagnose <卡在哪>",
    detail: "",
  });

  const r = DiagnoseAction.of().run(ctxOf(root, "diagnose", "卡在取号"));
  assert.equal(r.ok, true);
  assert.match(r.detail, /^已建诊断派单 .*（使用全新会话 capitalist-diagnose，不占用并发名额）：卡在取号$/, r.detail);
  const rec = rows(root)[0];
  assert.equal(rec.role, "diagnose");
  assert.deepEqual(rec.tags, ["diagnose"]);
  assert.equal(rec.urgent, true);
});

test("fix：缺内容拒绝；成功建修复单并用带 id 后缀的新会话", () => {
  const {FixAction} = handlers("FixAction");
  const root = sandbox();

  assert.deepEqual(FixAction.of().run(ctxOf(root, "fix", "")), {
    ok: false,
    reason: "fix 缺少内容：写成 fix <卡在哪>",
    detail: "",
  });

  const r = FixAction.of().run(ctxOf(root, "fix", "修一下取号"));
  assert.equal(r.ok, true);
  assert.match(r.detail, /^已建修复派单 .+（使用全新会话 capitalist-fix-.+，不占用并发名额）：修一下取号$/, r.detail);
  const rec = rows(root)[0];
  assert.equal(rec.role, "fix");
  assert.match(rec.tags[0], /^fix-.+$/);
});

test("reload：答复分三段、用统一分隔符，段数与内容保持不变", async () => {
  const {ReloadAction} = handlers("ReloadAction");
  const root = sandbox();

  const r = await ReloadAction.of().run(ctxOf(root, "reload", ""));
  assert.equal(r.ok, true);
  assert.match(r.detail, /^已落盘快照 gen \d+｜上下文 \d+ -> \d+ 字｜待复验 \d+ 片、继续做 \d+ 片$/, r.detail);
});

test("concurrency：非正整数拒绝；正整数返回答复，生效值传给分发层", async () => {
  const {ConcurrencyAction} = handlers("ConcurrencyAction");
  const root = sandbox();

  assert.deepEqual(ConcurrencyAction.of().run(ctxOf(root, "concurrency", "0")), {
    ok: false,
    reason: "concurrency 需要正整数，收到“0”",
    detail: "",
  });
  assert.deepEqual(ConcurrencyAction.of().run(ctxOf(root, "concurrency", "")), {
    ok: false,
    reason: "concurrency 需要正整数，收到“（空）”",
    detail: "",
  });
  assert.deepEqual(ConcurrencyAction.of().run(ctxOf(root, "concurrency", "3")), {
    ok: true,
    reason: "",
    detail: "并行度：3",
  });

  /* 生效点在分发层：处理器只给回执，`next` 由 applySupervisorDirectives 返回。 */
  DirectService.of().appendSupervisorDirective(root, {action: "concurrency", arg: "4"});
  const out = await __testing.applySupervisorDirectives({
    root,
    policy: {data: {}},
    state: TaskStateModel.of().load(root),
    wopts: {},
    concurrency: null,
    out: () => {
    },
  });
  assert.equal(out.concurrency, 4);
});

test("queue：缺编号 / 找不到 / 不在队列三条拒绝，排队派单插到队首", () => {
  const {QueueAction} = handlers("QueueAction");
  const root = sandbox();

  assert.deepEqual(QueueAction.of().run(ctxOf(root, "queue", "")), {
    ok: false,
    reason: "queue 缺少派单编号（`DO: queue #03` 或直接写派单 id）",
    detail: "",
  });
  assert.deepEqual(QueueAction.of().run(ctxOf(root, "queue", "#9")), {
    ok: false,
    reason: "未找到 #9 对应的进行中派单：可能已结束或尚未建单",
    detail: "",
  });
  assert.deepEqual(QueueAction.of().run(ctxOf(root, "queue", "9-9")), {
    ok: false,
    reason: "派单 9-9 不在排队队列中：插队仅对未开始的派单有效。抢占运行中的派单用 promote。",
    detail: "",
  });

  seed(root, {id: "1-1", shard: "a", lineage: "1-1"});
  assert.deepEqual(QueueAction.of().run(ctxOf(root, "queue", "#1")), {
    ok: true,
    reason: "",
    detail: "已插到队首：空出槽位后优先执行，运行中的进程不受影响",
  });
});

test("promote：缺编号 / 找不到两条拒绝，排队派单置顶", () => {
  const {PromoteAction} = handlers("PromoteAction");
  const root = sandbox();

  assert.deepEqual(PromoteAction.of().run(ctxOf(root, "promote", "")), {
    ok: false,
    reason: "promote 缺少派单编号（`DO: promote #03` 或直接写派单 id）",
    detail: "",
  });
  assert.deepEqual(PromoteAction.of().run(ctxOf(root, "promote", "#9")), {
    ok: false,
    reason: "未找到 #9 对应的进行中派单：可能已结束或尚未建单",
    detail: "",
  });

  seed(root, {id: "1-1", shard: "a", lineage: "1-1"});
  const r = PromoteAction.of().run(ctxOf(root, "promote", "#1"));
  assert.equal(r.ok, true);
  assert.match(r.detail, /^(已置顶，下一轮启动|已腾出槽位，下一轮立即执行)(｜越过 \d+ 个排队中的派单)?$/, r.detail);
});

test("retry 是 redo 的旧名：缺号拒绝，失败派单按任务号重开", () => {
  const {RetryAction} = handlers("RetryAction");
  const root = sandbox();

  assert.deepEqual(RetryAction.entry.run(ctxOf(root, "retry", "")), {
    ok: false,
    reason: "重派要写任务号：`DO: redo #<任务号>`",
    detail: "",
  });
  // 旧版此处按“派单引用”查找；现在只认任务号，非编号一律按缺号拒绝。
  assert.deepEqual(RetryAction.entry.run(ctxOf(root, "retry", "zzz")), {
    ok: false,
    reason: "重派要写任务号：`DO: redo #<任务号>`",
    detail: "",
  });

  seed(root, {id: "3-1", shard: "c", lineage: "3-1", status: "failed"});
  const r = RetryAction.entry.run(ctxOf(root, "retry", "#3"));
  assert.equal(r.ok, true);
  assert.match(r.detail, /^已重开 #.+：新派单 .+，下一轮调度启动$/, r.detail);
  assert.ok(r.dispatch, "结果应包含新派单 id");
});

test("redo：缺编号 / 派单号 / 进行中三种拒绝；已结束派单重开为新派单", () => {
  const {RedoAction} = handlers("RedoAction");
  const root = sandbox();

  assert.deepEqual(RedoAction.of().run(ctxOf(root, "redo", "")), {
    ok: false,
    reason: "重派要写任务号：`DO: redo #<任务号>`",
    detail: "",
  });

  // 派单号只表示第几次执行：显式拒绝，不按前缀截成任务号执行。
  assert.deepEqual(RedoAction.of().run(ctxOf(root, "redo", "#96-1")), {
    ok: false,
    reason: "#96-1 是派单号（某一次执行），不能作为重派参数；重派按任务号定位，写 DO: redo #96",
    detail: "",
  });
  assert.deepEqual(RedoAction.of().run(ctxOf(root, "redo", "96-1")), {
    ok: false,
    reason: "#96-1 是派单号（某一次执行），不能作为重派参数；重派按任务号定位，写 DO: redo #96",
    detail: "",
  });

  seed(root, {id: "1-1", shard: "a", lineage: "1-1"});
  assert.deepEqual(RedoAction.of().run(ctxOf(root, "redo", "#1")), {
    ok: false,
    reason: "#1 正在执行（派单 1-1），不重开。改规则用 amend #1 <内容>；放弃该派单用 cancel #1",
    detail: "",
  });

  seed(root, {id: "2-1", shard: "b", lineage: "2-1", status: "closed"});
  const r = RedoAction.of().run(ctxOf(root, "redo", "#2"));
  assert.equal(r.ok, true);
  assert.match(r.detail, /^已重开 #.+：新派单 .+，下一轮调度启动$/, r.detail);
  assert.ok(r.dispatch, "结果应包含新派单 id");
});

test("ask：缺问题 / 超 500 字两条拒绝；成功时只读状态并记录 supervisor_answer 事件", () => {
  const {AskAction} = handlers("AskAction");
  const root = sandbox();

  assert.deepEqual(AskAction.of().run(ctxOf(root, "ask", "")), {
    ok: false,
    reason: "ask 缺少问题：写成 ask <一句话>",
    detail: "",
  });
  assert.deepEqual(AskAction.of().run(ctxOf(root, "ask", "问".repeat(501))), {
    ok: false,
    reason: "问题过长（上限 500 字）",
    detail: "",
  });

  assert.deepEqual(AskAction.of().run(ctxOf(root, "ask", "现在什么状态")), {
    ok: true,
    reason: "",
    detail: "已回答，见监工流",
  });
  const ev = JsonFileUtils.of().readJsonl(LedgerModel.of().eventsPath(root)).find((x) => x.event === "supervisor_answer");
  assert.ok(ev, "应记录 supervisor_answer 事件");
  assert.match(String(ev.answer), /^问：现在什么状态｜第 \d+ 轮调度；/);
  assert.match(String(ev.answer), /派单未暂停/);
});

test("instruct：仍按未知动作拒绝，不恢复旧契约", () => {
  const {InstructAction} = handlers("InstructAction");
  const root = sandbox();
  assert.deepEqual(InstructAction.of().run(ctxOf(root, "instruct", "随便说点")), {
    ok: false,
    reason: "未知动作“instruct”：指令未执行，正确写法见帮助。",
    detail: "",
  });
});

test("unknown：空动作与未注册动作均使用兜底文案", () => {
  const {UnknownAction} = handlers("UnknownAction");
  const root = sandbox();

  assert.deepEqual(UnknownAction.of().run(ctxOf(root, "", "")), {
    ok: false,
    reason: "未知动作“（空）”：指令未执行，正确写法见帮助。",
    detail: "",
  });
  assert.deepEqual(UnknownAction.of().run(ctxOf(root, "nope", "")), {
    ok: false,
    reason: "未知动作“nope”：指令未执行，正确写法见帮助。",
    detail: "",
  });
});
