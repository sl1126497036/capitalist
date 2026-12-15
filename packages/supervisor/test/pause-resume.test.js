/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 暂停调度与恢复调度：同一入口覆盖全部未结派单，恢复后按原状态继续。
 *
 * 与 `pause-dispatch.test.js` 的分工：前者验证单张标记与看板分档，本文件验证调度级动作，
 * 重点是“运行中退回排队、待重派与排队都能一次恢复”。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchTreeRules} = require("../dist/model/rules/DispatchTreeRules.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {NewDispatchModel} = require("../dist/model/dispatch/NewDispatchModel.js");
const {ReviewService} = require("../dist/service/loop/ReviewService.js");
const {PauseModel} = require("../dist/model/record/PauseModel.js");
const {PauseService} = require("../dist/service/loop/PauseService.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {ThreadsService} = require("../dist/service/board/thread/ThreadsService.js");
const {CommandRouterService} = require("../dist/service/board/command/CommandRouterService.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-pause-resume-"));
  RootInitModel.of().createTaskRoot({target: "暂停恢复", policySpec: "minimal", root});
  return root;
}

/** 创建一张派单；进程记录单独用 worker() 挂接。 */
function put(root, id, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date(Date.now() - 60_000).toISOString(),
    stage: "S1",
    shard: id,
    action: `做 ${id}`,
    status: "open",
    ...extra,
  });
}

/** 挂一条工作进程记录；`pid` 用于“进程未退出”的判定。 */
function worker(root, id, dispatch, status, pid = 0) {
  WorkersModel.of().registerWorker(root, {
    id,
    host: "generic",
    pid,
    session: `s-${id}`,
    dispatch,
    shard: dispatch,
    stage: "S1",
    started_at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat_at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat_ts: Date.now() / 1000 - 60,
    status,
    log: join(root, ".capitalist", "workers", id, "output.log"),
  });
}

const rowOf = (root, id) => DispatchReadsModel.of().readDispatches(root).find((d) => d.id === id);

test("暂停调度：运行中退回排队并记住原态，待重派与排队各自标记", () => {
  const root = sandbox();
  put(root, "D-run", {status: "claimed", worker: "W-run"});
  put(root, "D-retry", {worker: "W-retry"});
  put(root, "D-queue", {});
  put(root, "D-report", {status: "reported", worker: "W-report"});
  worker(root, "W-run", "D-run", "running");
  worker(root, "W-retry", "D-retry", "exited");
  worker(root, "W-report", "D-report", "exited");

  const marks = PauseService.of().pauseAll(root, "board", "测试暂停");

  assert.strictEqual(marks.marked, 4);
  assert.deepStrictEqual(marks.origins, {running: 1, retry: 1, queued: 1, review: 1});

  const run = rowOf(root, "D-run");
  assert.strictEqual(run.status, "open", "claimed 必须退回 open，否则回收会判成进程丢失");
  assert.strictEqual(run.paused_from, "running");
  assert.ok(run.paused_at);
  assert.match(String(run.note), /恢复后继续执行/);

  assert.strictEqual(rowOf(root, "D-retry").paused_from, "retry");
  assert.strictEqual(rowOf(root, "D-queue").paused_from, "queued");
  const report = rowOf(root, "D-report");
  assert.strictEqual(report.status, "reported", "等裁决的派单保持状态，恢复后仍等裁决");
  assert.strictEqual(report.paused_from, "review");

  assert.ok(PauseModel.of().readPause(root), "暂停文件与派单标记必须同时成立");
});

test("恢复调度：标记全清，运行中的派单回到可领取状态", () => {
  const root = sandbox();
  put(root, "D-run", {status: "claimed", worker: "W-run"});
  put(root, "D-queue", {});
  worker(root, "W-run", "D-run", "running");

  PauseService.of().pauseAll(root, "board", "测试");
  assert.strictEqual(DispatchTreeRules.of().firstOpenDispatch(root), undefined, "暂停期间不出现在可领取队列");

  const outcome = PauseService.of().resumeAll(root, "board");
  assert.strictEqual(outcome.ok, true);
  assert.strictEqual(outcome.cleared, 2);
  assert.strictEqual(outcome.kept.length, 0);
  assert.strictEqual(PauseModel.of().readPause(root), null);

  for (const id of ["D-run", "D-queue"]) {
    const d = rowOf(root, id);
    assert.strictEqual(d.paused_at, undefined);
    assert.strictEqual(d.paused_from, undefined);
    assert.strictEqual(d.status, "open");
  }
  assert.ok(DispatchTreeRules.of().firstOpenDispatch(root), "恢复后重新进入调度");
});

test("暂停期间不推进等确认与待裁决：到点也不结算", () => {
  const root = sandbox();
  const past = new Date(Date.now() - 60_000).toISOString();
  put(root, "D-review", {status: "review", review_until: past});
  put(root, "D-reported", {status: "reported", reported_at: past});

  PauseService.of().pauseAll(root, "board", "测试");
  assert.deepStrictEqual(ReviewService.of().sweepReviews(root), []);
  assert.deepStrictEqual(DispatchWriteModel.of().sweepReported(root), {reopened: [], capped: []});
  assert.strictEqual(rowOf(root, "D-review").status, "review");
  assert.strictEqual(rowOf(root, "D-reported").status, "reported");
});

test("终态不随恢复复活：暂停期间取消的单恢复后仍是 canceled", () => {
  const root = sandbox();
  put(root, "D-a", {});
  PauseService.of().pauseAll(root, "board", "测试");

  assert.ok(DispatchWriteModel.of().cancelDispatch(root, "D-a", "用户取消"));
  const outcome = PauseService.of().resumeAll(root, "user");
  assert.strictEqual(outcome.ok, true);

  const d = rowOf(root, "D-a");
  assert.strictEqual(d.status, "canceled");
  assert.strictEqual(d.paused_at, undefined, "取消时一并清除标记，不留脏数据");
  assert.strictEqual(DispatchWriteModel.of().wakeDispatch(root, "D-a"), null, "终态不接受唤醒");
});

test("进程未退出时保留暂停：恢复会与残留进程重复执行", () => {
  const root = sandbox();
  put(root, "D-run", {status: "claimed", worker: "W-run"});
  /* 用当前进程的 pid：判活为真，模拟“终止未确认”的残留进程。 */
  worker(root, "W-run", "D-run", "exited", process.pid);

  PauseService.of().pauseAll(root, "board", "测试");
  const outcome = PauseService.of().resumeAll(root, "board");

  assert.strictEqual(outcome.cleared, 0);
  assert.strictEqual(outcome.kept.length, 1);
  assert.match(outcome.kept[0].reason, /进程未退出/);
  const d = rowOf(root, "D-run");
  assert.ok(d.paused_at, "仍在运行的派单必须保持暂停");
  assert.match(String(d.paused_reason), /进程未退出/);
});

test("看板：运行中的派单暂停后显示暂停中，不再显示待重派", () => {
  const root = sandbox();
  put(root, "D-run", {status: "claimed", worker: "W-run"});
  worker(root, "W-run", "D-run", "running");

  PauseService.of().pauseAll(root, "board", "测试");
  /* 暂停动作会停止进程；此处补充进程已退出的记录，复现界面所见的状态组合。 */
  WorkersModel.of().saveWorker(root, {...WorkersModel.of().loadWorker(root, "W-run"), status: "exited"});

  const t = ThreadsService.of().buildThreads(root).find((x) => x.dispatch === "D-run");
  assert.ok(t);
  assert.strictEqual(t.status, "paused", "进程行也要先判暂停");
});

test("看板唤醒动作属于允许的动作：不再返回未知动作", () => {
  const root = sandbox();
  put(root, "D-a", {});
  DispatchWriteModel.of().holdDispatch(root, "D-a", "startup", "测试");

  const r = CommandRouterService.of().runCommand(root, {action: "wake", id: "D-a"});
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(rowOf(root, "D-a").paused_at, undefined);
});

test("等确认的单恢复后计时顺延，不因暂停被判超时", () => {
  const root = sandbox();
  const {readFileSync, writeFileSync} = require("node:fs");
  const expired = new Date(Date.now() - 60_000).toISOString();
  put(root, "D-review", {status: "review", review_until: expired});
  PauseService.of().pauseAll(root, "board", "测试");

  /* 将暂停时刻改到 30 分钟前：模拟长时间暂停，此时 review_until 早已过期。 */
  const file = join(root, ".capitalist", "inbox", "dispatch.jsonl");
  const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  for (const r of rows) {
    if (r.id === "D-review") r.paused_at = new Date(Date.now() - 30 * 60_000).toISOString();
  }
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

  PauseService.of().resumeAll(root, "board");
  const d = rowOf(root, "D-review");
  assert.ok(Date.parse(String(d.review_until)) > Date.now(), "恢复后应还有剩余确认时间");
  assert.deepStrictEqual(ReviewService.of().sweepReviews(root), [], "恢复瞬间不应被判超时");
});

test("全局暂停期间点名唤醒的派单不会被下一轮补充标记覆盖", () => {
  const root = sandbox();
  put(root, "D-a", {});
  put(root, "D-b", {});

  const paused = PauseService.of().pauseAll(root, "board", "测试");
  assert.ok(DispatchWriteModel.of().wakeDispatch(root, "D-a"), "点名唤醒成功");
  assert.strictEqual(rowOf(root, "D-a").paused_at, undefined);

  /* 主循环每轮补充标记：默认设置下会再标一次，wake_at 晚于暂停时刻的派单必须跳过。 */
  PauseModel.of().pauseLiveDispatches(root, "supervisor", "测试", {since: paused.at});
  assert.strictEqual(rowOf(root, "D-a").paused_at, undefined, "唤醒后不应被重新标记");
  assert.ok(rowOf(root, "D-b").paused_at, "其余派单保持暂停");
});

test("排空式停止的门闩与用户暂停分开：不冻结进行中派单", () => {
  const root = sandbox();
  put(root, "D-a", {});
  const gate = PauseModel.of().setPauseGate(root, "supervisor", "停止请求", true);
  assert.strictEqual(gate.drain, true);

  const rec = PauseModel.of().readPause(root);
  assert.strictEqual(rec?.drain, true, "drain 要落盘，监工每轮据此跳过停止动作");
  assert.strictEqual(rowOf(root, "D-a").paused_at, undefined, "排空停止只挡新派单，不打暂停标记");
});

test("排空式停止不冻结进行中派单：pauseRun 遇到 drain 门闩直接返回", () => {
  const root = sandbox();
  put(root, "D-a", {status: "claimed", worker: "W-a"});
  worker(root, "W-a", "D-a", "running", 0);

  const gate = PauseModel.of().setPauseGate(root, "supervisor", "停止请求", true);
  require("../dist/service/loop/LoopTestHooks.js").__testing.pauseRun(root, gate, () => {
  });

  assert.strictEqual(WorkersModel.of().loadWorker(root, "W-a").status, "running", "排空停止不应停止进程");
  assert.strictEqual(rowOf(root, "D-a").status, "claimed");
  assert.strictEqual(rowOf(root, "D-a").paused_at, undefined, "也不应打暂停标记");
});

test("空档期暂停同样落门闩：没有未结派单也要挡住下一个派单", () => {
  const root = sandbox();
  const r = PauseService.of().pauseAll(root, "board", "空档期点暂停");
  assert.strictEqual(r.marked, 0, "没有可打标记的派单");
  assert.strictEqual(r.phase, "idle", "答复按“已暂停、当前无未结派单”作答");
  assert.ok(PauseModel.of().readPause(root), "门闩必须落盘，否则之后新建的派单直接开跑");
});

test("空档期暂停后新建的派单先以暂停态入列，不直接开跑", () => {
  const root = sandbox();
  PauseService.of().pauseAll(root, "board", "空档期点暂停");
  // 监工复查收工时补派的一单：建单只有 commitDispatch 一个入口，落盘即带暂停标记。
  NewDispatchModel.of().commitDispatch(root, {
    id: "98-1",
    at: new Date().toISOString(),
    stage: "S1",
    shard: "98-1",
    action: "补派",
    status: "open",
  });

  const row = rowOf(root, "98-1");
  assert.ok(row.paused_at, "暂停期间建的派单要带暂停标记");
  assert.strictEqual(row.paused_from, "queued", "来源是排队，恢复后按原序调度");
});

test("已暂停但派单都已结束时，重复暂停如实报告仍在暂停态", () => {
  const root = sandbox();
  put(root, "D-a", {});
  PauseService.of().pauseAll(root, "board", "测试");
  DispatchWriteModel.of().cancelDispatch(root, "D-a", "用户取消");

  const again = PauseService.of().pauseAll(root, "board", "测试");
  assert.strictEqual(again.phase, "again", "文件仍存在便不得报告为未暂停");
  assert.ok(PauseModel.of().readPause(root));
});

test("手工删除暂停文件后，主循环兜底清除标记", () => {
  const root = sandbox();
  put(root, "D-a", {});
  PauseService.of().pauseAll(root, "board", "测试");
  /* 用户按帮助里的办法直接删文件，不经过 resume。 */
  require("node:fs").unlinkSync(PauseModel.of().pausePath(root));

  const cleared = PauseService.of().resumeDanglingMarks(root, "supervisor");
  assert.strictEqual(cleared, 1);
  assert.strictEqual(rowOf(root, "D-a").paused_at, undefined);
});

test("会话面板的暂停不随门闩清理解除：没有 pause.json 也保持暂停", () => {
  const root = sandbox();
  put(root, "D-a", {});

  assert.strictEqual(PauseService.of().pauseDispatch(root, "D-a", "user", "用户在会话面板暂停").ok, true);
  /* 单任务暂停不写 pause.json：主循环每轮的兜底清理必须跳过该标记。 */
  assert.strictEqual(PauseService.of().resumeDanglingMarks(root, "supervisor"), 0);

  const d = rowOf(root, "D-a");
  assert.ok(d.paused_at, "用户的暂停只能由用户解除");
  assert.strictEqual(d.paused_scope, "dispatch");
  assert.strictEqual(DispatchTreeRules.of().firstOpenDispatch(root), undefined, "暂停的派单不进入调度");
});

test("恢复调度只解除调度暂停：用户的单任务暂停保留并写明原因", () => {
  const root = sandbox();
  put(root, "D-user", {});
  put(root, "D-gate", {});
  PauseService.of().pauseDispatch(root, "D-user", "user", "用户在会话面板暂停");
  PauseService.of().pauseAll(root, "board", "调度暂停");

  const outcome = PauseService.of().resumeAll(root, "board");
  assert.strictEqual(outcome.ok, true);
  assert.strictEqual(outcome.cleared, 1, "只清调度暂停的那一条");
  assert.strictEqual(rowOf(root, "D-gate").paused_at, undefined);

  const kept = rowOf(root, "D-user");
  assert.ok(kept.paused_at, "用户的暂停不随整轮调度恢复");
  assert.match(outcome.kept.map((k) => k.reason).join(), /用户暂停/);
});

test("等用户决策的挂起不随恢复调度解除", () => {
  const root = sandbox();
  put(root, "D-ask", {
    paused_at: new Date().toISOString(),
    paused_by: "supervisor",
    paused_reason: "等用户决策：需要先确认权限",
    paused_scope: "user",
  });

  const outcome = PauseService.of().resumeAll(root, "board");
  assert.strictEqual(outcome.cleared, 0, "非门闩来源的挂起一律不清");
  const kept = rowOf(root, "D-ask");
  assert.ok(kept.paused_at, "等答复的派单不能随整轮调度放回队列");
  assert.match(outcome.kept.map((k) => k.reason).join(), /等用户决策/);
});

test("唤醒清除暂停来源，不留旧标记", () => {
  const root = sandbox();
  put(root, "D-a", {});
  PauseService.of().pauseDispatch(root, "D-a", "user", "用户在会话面板暂停");

  assert.ok(DispatchWriteModel.of().wakeDispatch(root, "D-a"));
  const d = rowOf(root, "D-a");
  assert.strictEqual(d.paused_at, undefined);
  assert.strictEqual(d.paused_scope, undefined);
});

test("全局暂停期间唤醒的派单按单步放行处理，暂停补偿不停止其进程", () => {
  const root = sandbox();
  put(root, "D-step", {status: "claimed", worker: "W-step"});
  put(root, "D-wait", {});
  worker(root, "W-step", "D-step", "running", 4_999_999);

  const gate = PauseService.of().pauseAll(root, "board", "全局暂停");
  const woken = PauseService.of().wakeDispatch(root, "D-step", "user(board)");
  assert.ok(woken.gateAt, "全局门闩存在时，唤醒结果应带门闩时间");

  // 单步放行后调度器可能已经拉起进程；暂停补偿不能再把它当成普通暂停进程停止。
  WorkersModel.of().saveWorker(root, {
    ...WorkersModel.of().loadWorker(root, "W-step"),
    status: "running",
  });
  require("../dist/service/loop/LoopTestHooks.js").__testing.pauseRun(root, gate, () => {});

  const step = rowOf(root, "D-step");
  assert.strictEqual(step.paused_at, undefined);
  assert.ok(PauseModel.of().releasedForGate(step, gate.at));
  assert.strictEqual(WorkersModel.of().loadWorker(root, "W-step").status, "running");

  const waiting = rowOf(root, "D-wait");
  assert.ok(waiting.paused_at, "未显式放行的派单仍保持全局暂停");
  assert.strictEqual(waiting.paused_scope, "all");
});

test("恢复调度后再次暂停，上一轮单步放行不跨门闩生效", () => {
  const root = sandbox();
  put(root, "D-a", {});

  const first = PauseService.of().pauseAll(root, "board", "第一次暂停");
  PauseService.of().wakeDispatch(root, "D-a", "user(board)");
  assert.ok(PauseModel.of().releasedForGate(rowOf(root, "D-a"), first.at));

  PauseService.of().resumeAll(root, "board");
  const second = PauseService.of().pauseAll(root, "board", "第二次暂停");

  const d = rowOf(root, "D-a");
  assert.ok(d.paused_at);
  assert.equal(PauseModel.of().releasedForGate(d, second.at), false);
});
