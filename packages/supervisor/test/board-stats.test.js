/** 看板统计只有一个真相源。 */

const {IdMapModel} = require("../dist/model/record/IdMapModel.js");
const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, writeFileSync, rmSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {ThreadPageService} = require("../dist/service/board/thread/ThreadPageService.js");
const {ViewsService} = require("../dist/service/board/view/ViewsService.js");
const {OverviewService} = require("../dist/service/board/view/OverviewService.js");
const {ThreadBucketService} = require("../dist/service/board/thread/ThreadBucketService.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {PathsModel} = require("../dist/model/record/PathsModel.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-stats-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  RootInitModel.of().createTaskRoot({target: "统计一致", policySpec: "minimal", root, supervisor: false});
  return root;
}

function worker(root, id, dispatch, status, shard) {
  const at = new Date(Date.now() - 60_000).toISOString();
  WorkersModel.of().registerWorker(root, {
    id,
    host: "generic",
    pid: 0,
    session: `s-${id}`,
    dispatch,
    shard,
    stage: "S0",
    started_at: at,
    heartbeat_at: at,
    heartbeat_ts: Date.now() / 1000 - 60,
    status,
    log: join(PathsModel.of().supervisorDir(root), "workers", id, "output.log"),
  });
}

/** 四种当前状态各一单：运行 / 排队 / 异常 / 完成（其中完成的一单已验收）。 */
function seed(root) {
  const at = new Date(Date.now() - 120_000).toISOString();
  const base = {at, stage: "S0", action: "做事", attempt: 1};

  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-run", ...base,
    shard: "run",
    status: "claimed",
    worker: "W-run"
  });
  DispatchWriteModel.of().appendDispatch(root, {id: "D-queued", ...base, shard: "queued", status: "open"});
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-fail", ...base, shard: "fail", status: "failed", worker: "W-fail",
    retry_verdict: "give_up", retry_why: "测试构造的终态失败",
  });
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-done", ...base,
    shard: "done",
    status: "done",
    worker: "W-done",
    done_at: at
  });

  worker(root, "W-run", "D-run", "running", "run");
  worker(root, "W-fail", "D-fail", "failed", "fail");
  worker(root, "W-done", "D-done", "exited", "done");

  /* 任务池：D-done 验收通过；其余派单不处于 accepted 状态。 */
  writeFileSync(
    join(PathsModel.of().supervisorDir(root), "ledger", "tasks.jsonl"),
    [
      {id: "T-run", title: "运行", state: "dispatched", dispatch: "D-run", stage: "S0"},
      {id: "T-done", title: "完成", state: "accepted", dispatch: "D-done", stage: "S0"},
      {id: "T-fail", title: "失败", state: "failed", dispatch: "D-fail", stage: "S0"},
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );
}

const SUM_KEYS = ["running", "queued", "review", "paused", "failed", "done", "ended", "canceled"];

function assertShape(c) {
  assert.equal(
    c.total,
    SUM_KEYS.reduce((n, k) => n + c[k], 0),
    `总数必须等于各状态之和：${JSON.stringify(c)}`,
  );
}

test("统计唯一来源：四处接口逐字段一致，且总数等于各状态之和", () => {
  const root = sandbox();
  try {
    seed(root);
    const page = ThreadPageService.of().buildThreadsPage(root, 500);
    const counts = page.counts;
    assert.deepStrictEqual(counts, {
      total: 4,
      running: 1,
      held: 0,
      queued: 1,
      review: 0,
      paused: 0,
      failed: 1,
      done: 1,
      ended: 0,
      canceled: 0,
      accepted: 1,
    });
    assertShape(counts);

    const capitalist = ViewsService.of().buildSupervisorStatus(root);
    assert.deepStrictEqual(capitalist.tasks, counts, "/api/supervisor 的任务统计必须同源");
    assert.equal(capitalist.running, counts.running, "兼容字段 running 也不能另算");
    assert.equal(capitalist.queued, counts.queued, "兼容字段 queued 也不能另算");

    const met = ViewsService.of().buildMetrics(root);
    assert.deepStrictEqual(met.stats, counts, "/api/metrics 的任务统计必须同源");
    assert.equal(met.done, counts.done, "兼容字段 done 不能另数 worker 收尾记录");
    assert.equal(met.queued, counts.queued, "兼容字段 queued 不能另数派单记录");

    const ov = OverviewService.of().buildOverview([root]);
    assert.deepStrictEqual(ov.tasks, counts, "/api/overview 的合计必须同源");
    assert.deepStrictEqual(ov.roots[0].tasks, counts, "overview 每根也必须同源");
    assertShape(ov.tasks);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("分页不改变统计：limit=1 时数字仍是全量", () => {
  const root = sandbox();
  try {
    seed(root);
    const one = ThreadPageService.of().buildThreadsPage(root, 1);
    assert.equal(one.threads.length, 1, "列表被截断");
    assert.equal(one.total, 4, "total 是任务总数");
    assert.deepStrictEqual(one.counts, ThreadPageService.of().buildThreadsPage(root, 500).counts, "统计与分页无关");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("未知状态归异常，不计入已完成", () => {
  const counts = ThreadBucketService.of().taskCountsOf([
    {id: "a", status: "running"},
    {id: "b", status: "gone"},
    /* 没有派单记录可查的 exited 无法明确结局，按异常显示，不默认已完成。 */
    {id: "c", status: "exited"},
    {id: "d", status: "canceled"},
    {id: "e", status: "exited", end: "done"},
  ]);
  assert.deepStrictEqual(counts, {
    total: 5,
    running: 1,
    held: 0,
    queued: 0,
    review: 0,
    paused: 0,
    failed: 2,
    done: 1,
    ended: 0,
    canceled: 1,
    accepted: 0,
  });
  assertShape(counts);
});

test("提问挂起保留的槽位单独计数，但不重复增加会话总数", () => {
  const counts = ThreadBucketService.of().taskCountsOf([
    {id: "a", status: "paused", bucket: "paused", slot_held: true, ask_state: "waiting"},
    {id: "b", status: "paused", bucket: "paused", ask_state: "answering"},
    {id: "c", status: "paused", bucket: "paused"},
  ]);
  assert.equal(counts.paused, 3);
  assert.equal(counts.held, 2);
  assert.equal(counts.total, 3);
});

test("同样的 exited 按结束码拆成 done / queue / review / bad", () => {
  const counts = ThreadBucketService.of().taskCountsOf([
    {id: "S0/done", status: "exited", end: "done"},
    {id: "S0/retry", status: "exited", end: "retry"},
    {id: "S0/judging", status: "exited", end: "judging"},
    {id: "S0/failed", status: "exited", end: "failed"},
  ]);
  assert.deepStrictEqual(counts, {
    total: 4,
    running: 0,
    held: 0,
    queued: 1,
    review: 1,
    paused: 0,
    failed: 1,
    done: 1,
    ended: 0,
    canceled: 0,
    accepted: 0,
  });
  assertShape(counts);
});

test("待裁决不计入排队：卡片写待裁决，排队计数不得将其计入", () => {
  const root = sandbox();
  try {
    seed(root);
    // D-queued 之外再造一张已上报、等裁决的派单，进程已退出。
    DispatchWriteModel.of().appendDispatch(root, {
      id: "D-judging", at: new Date().toISOString(), stage: "S0", action: "做事", attempt: 1,
      shard: "judging", status: "reported", worker: "W-judging",
    });
    worker(root, "W-judging", "D-judging", "exited", "judging");

    const counts = ThreadPageService.of().buildThreadsPage(root, 500).counts;
    assert.strictEqual(counts.review, 1, `待裁决应单独计：${JSON.stringify(counts)}`);
    assert.strictEqual(counts.queued, 1, `排队只算真正在排队的：${JSON.stringify(counts)}`);
    assertShape(counts);

    const sup = ViewsService.of().buildSupervisorStatus(root);
    assert.strictEqual(sup.tasks.review, 1, "监工底栏与左栏同源");
    assert.strictEqual(sup.queued, 1, "兼容字段 queued 同样不含待裁决");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
