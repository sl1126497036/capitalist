/**
 * 可读性整改（条件判断部分）的等价性回归。
 *
 * 覆盖文案可读性判据 K-01 ~ K-09、K-16 ~ K-18。每个用例只取改写前后应给出同一结果的边界值：
 * 集合内外的状态、有暂停标记与无、已了结与未了结、进程存活与已退出。
 *
 * 这组用例不清理临时目录：本机安全策略会拦截删除动作，清理失败会把通过判为失败。
 */

const {PreemptService} = require("../dist/service/loop/phases/scheduling/PreemptService.js");
const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve, dirname} = require("node:path");

const PKG = resolve(__dirname, "..");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {IdLockTimeoutError} = require("../dist/model/record/IdLockModel.js");
const {IdLockModel} = require("../dist/model/record/IdLockModel.js");
const {FileLockModel} = require("../dist/model/record/FileLockModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {locks} = require("../dist/model/record/PathLayoutModel.js");
const {CmdQuoteService} = require("../dist/service/board/command/CmdQuoteService.js");
const {CommandRouterService} = require("../dist/service/board/command/CommandRouterService.js");
const {ThreadBucketService} = require("../dist/service/board/thread/ThreadBucketService.js");
const {TakeoverService} = require("../dist/service/loop/TakeoverService.js");
const {ViewsService} = require("../dist/service/board/view/ViewsService.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
const {LoopQueriesService} = require("../dist/service/loop/LoopQueriesService.js");
const {isOwnedLiveTarget} = require("../dist/adapter/agent/OrphanGuardGateway.js").__testing;

const {occupiesLane, isHeldUnsettled, needsFreeze, chainHasOutcomeOrLive} = __testing;

function sandbox(tag) {
  const root = mkdtempSync(join(tmpdir(), `capitalist-r1-${tag}-`));
  RootInitModel.of().createTaskRoot({target: "可读性整改", policySpec: "minimal", root});
  return root;
}

function put(root, row) {
  DispatchWriteModel.of().appendDispatch(root, {
    id: row.id,
    at: new Date().toISOString(),
    stage: "S1",
    shard: row.shard ?? row.id,
    action: row.action ?? `做 ${row.id}`,
    status: row.status ?? "open",
    ...row,
  });
  return row;
}

/* ---------- K-01 重试循环：过期锁接管后重建 ---------- */

test("K-01 锁已过期：接管后重建，临界区照常执行", () => {
  const root = sandbox("k01-expired");
  const locks = join(root, ".capitalist", "locks");
  mkdirSync(locks, {recursive: true});
  /* 持有者是本进程但已过期：原式进入“到期接管”分支，改后仍须进入同一分支。 */
  writeFileSync(
    join(locks, "no-retry.lock"),
    `${JSON.stringify({
      key: "retry",
      token: "old-token",
      pid: process.pid,
      at: Date.now() - 10_000,
      expires_at: Date.now() - 1,
    })}\n`,
  );
  const got = IdLockModel.of().withNoLock(root, "retry", () => "entered", {retries: 0, waitMs: 1});
  assert.strictEqual(got, "entered");
});

test("K-01 锁未过期且持有者存活：不接管，重试用尽报超时", () => {
  const root = sandbox("k01-live");
  const locks = join(root, ".capitalist", "locks");
  mkdirSync(locks, {recursive: true});
  writeFileSync(
    join(locks, "no-retry.lock"),
    `${JSON.stringify({
      key: "retry",
      token: "live-token",
      pid: process.pid,
      at: Date.now(),
      expires_at: Date.now() + 60_000,
    })}\n`,
  );
  assert.throws(
    () => IdLockModel.of().withNoLock(root, "retry", () => "entered", {retries: 0, waitMs: 1}),
    (err) => err instanceof IdLockTimeoutError,
  );
});

test("K-01 锁持有者已退出：即使未到期也接管", () => {
  const root = sandbox("k01-dead");
  const locks = join(root, ".capitalist", "locks");
  mkdirSync(locks, {recursive: true});
  writeFileSync(
    join(locks, "no-retry.lock"),
    `${JSON.stringify({
      key: "retry",
      token: "dead-token",
      /* 超出本机 pid 上限：一定不存在。 */
      pid: 999_999,
      at: Date.now(),
      expires_at: Date.now() + 60_000,
    })}\n`,
  );
  assert.strictEqual(IdLockModel.of().withNoLock(root, "retry", () => "entered", {retries: 0, waitMs: 1}), "entered");
});

/* ---------- K-02 重派状态集合 ---------- */

/**
 * 重开经本地 CLI，CLI 会拒绝工作进程身份。用例要验的是状态判定，
 * 调用期间临时移除工作进程环境，返回后原样恢复。
 */
function asSupervisor(fn) {
  const saved = process.env.CAPITALIST_WORKER_ID;
  delete process.env.CAPITALIST_WORKER_ID;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CAPITALIST_WORKER_ID;
    else process.env.CAPITALIST_WORKER_ID = saved;
  }
}

test("K-02 可重派状态：open / claimed 直接放行；已结束的四种状态进入重开", () => {
  const root = sandbox("k02");
  put(root, {id: "1-1", worker: "1-P1", status: "open"});
  put(root, {id: "2-1", worker: "2-P1", status: "claimed"});
  assert.deepStrictEqual(CmdQuoteService.of().reopenDispatch(root, "1-P1"), {ok: true, reason: ""});
  assert.deepStrictEqual(CmdQuoteService.of().reopenDispatch(root, "2-P1"), {ok: true, reason: ""});

  for (const status of ["done", "failed", "review", "closed"]) {
    put(root, {id: `${status}-1`, worker: `${status}-P1`, status, shard: status});
    const r = asSupervisor(() => CmdQuoteService.of().reopenDispatch(root, `${status}-P1`));
    assert.strictEqual(r.ok, true, `${status} 应当可重派：${r.reason}`);
    const row = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === `${status}-1`);
    assert.strictEqual(row.status, "open", `${status} 重开后应回到 open`);
    assert.ok(row.wake_at, `${status} 重开后应写入唤醒时间`);
  }
});

test("K-02 集合外状态：不允许重派，提示与文案不变", () => {
  const root = sandbox("k02-out");
  put(root, {id: "1-1", worker: "1-P1", status: "paused"});
  put(root, {id: "2-1", worker: "2-P1", status: "reported"});
  for (const [thread, id] of [["1-P1", "1-1"], ["2-P1", "2-1"]]) {
    assert.deepStrictEqual(CmdQuoteService.of().reopenDispatch(root, thread), {
      ok: false,
      reason: "该派单当前状态不允许重派"
    });
    assert.strictEqual(DispatchReadsModel.of().readDispatches(root).find((d) => d.id === id).status, thread === "1-P1" ? "paused" : "reported");
  }
});

/* ---------- K-03 占用者判定的边界 ---------- */

test("K-03 其他进程写入同一文件：识别写入者", () => {
  const root = sandbox("k03-other");
  const file = join(root, "occupied.txt");
  writeFileSync(file, "one\n");
  FileLockModel.of().noteRead(root, "me", file);
  writeFileSync(file, "one\ntwo\nthree\n");
  LedgerModel.of().recordEvent(root, "file_write", {worker: "other", file, tool: "Write"});
  const r = FileLockModel.of().checkStale(root, "me", file);
  assert.strictEqual(r.stale, true);
  assert.strictEqual(r.by, "other");
});

test("K-03 自身写入的、非写入工具、其他文件：均不算占用者", () => {
  const mine = sandbox("k03-self2");
  const f2 = join(mine, "a.txt");
  writeFileSync(f2, "x");
  FileLockModel.of().noteRead(mine, "me", f2);
  writeFileSync(f2, "xx");
  LedgerModel.of().recordEvent(mine, "file_write", {worker: "me", file: f2, tool: "Write"});
  assert.strictEqual(FileLockModel.of().checkStale(mine, "me", f2).by, undefined);

  const readOnly = sandbox("k03-read");
  const f3 = join(readOnly, "b.txt");
  writeFileSync(f3, "x");
  FileLockModel.of().noteRead(readOnly, "me", f3);
  writeFileSync(f3, "xx");
  LedgerModel.of().recordEvent(readOnly, "file_write", {worker: "other", file: f3, tool: "Read"});
  const r3 = FileLockModel.of().checkStale(readOnly, "me", f3);
  assert.strictEqual(r3.stale, true, "版本确实变了");
  assert.strictEqual(r3.by, undefined, "读工具不算写入者");

  const otherFile = sandbox("k03-file");
  const f4 = join(otherFile, "c.txt");
  writeFileSync(f4, "x");
  FileLockModel.of().noteRead(otherFile, "me", f4);
  writeFileSync(f4, "xx");
  LedgerModel.of().recordEvent(otherFile, "file_write", {
    worker: "other",
    file: join(otherFile, "other.txt"),
    tool: "Write"
  });
  assert.strictEqual(FileLockModel.of().checkStale(otherFile, "me", f4).by, undefined);
});

test("K-03 文件未改动：不判过期", () => {
  const root = sandbox("k03-clean");
  const file = join(root, "clean.txt");
  writeFileSync(file, "same\n");
  FileLockModel.of().noteRead(root, "me", file);
  assert.deepStrictEqual(FileLockModel.of().checkStale(root, "me", file), {stale: false});
});

test("K-03 本进程写入后版本变化：归因于本进程写入并刷新基线，其他进程写入仍被拒绝", () => {
  const root = sandbox("k03-self-write");
  const file = join(root, "render.py");
  writeFileSync(file, "v1\n");
  FileLockModel.of().noteRead(root, "12-P1", file);
  // 写放行事件记录目标路径（新格式），随后工作进程执行编辑。
  LedgerModel.of().recordEvent(root, "tool", {
    worker: "12-P1", tool: "Edit", lock: "held", mode: "write", paths: [file],
  });
  writeFileSync(file, "v2\n");
  assert.deepStrictEqual(FileLockModel.of().checkStale(root, "12-P1", file), {stale: false}, "本进程写入不判定为过期");

  // 基线已刷新：连续修改同一文件仍予放行。
  LedgerModel.of().recordEvent(root, "tool", {
    worker: "12-P1", tool: "Edit", lock: "held", mode: "write", paths: [file],
  });
  writeFileSync(file, "v3\n");
  assert.deepStrictEqual(FileLockModel.of().checkStale(root, "12-P1", file), {stale: false}, "连续编辑不重复触发拒绝");

  // 其他进程写入后版本变化：拒绝并指明写入者。
  LedgerModel.of().recordEvent(root, "tool", {
    worker: "11-P1", tool: "Edit", lock: "held", mode: "write", paths: [file],
  });
  writeFileSync(file, "v4\n");
  const other = FileLockModel.of().checkStale(root, "12-P1", file);
  assert.strictEqual(other.stale, true);
  assert.strictEqual(other.by, "11-P1");
});

test("K-03 无写记录的外部改动仍判定为过期，不归因于本进程", () => {
  const root = sandbox("k03-external");
  const file = join(root, "script.py");
  writeFileSync(file, "a\n");
  FileLockModel.of().noteRead(root, "12-P1", file);
  writeFileSync(file, "a\nb\n");
  const r = FileLockModel.of().checkStale(root, "12-P1", file);
  assert.strictEqual(r.stale, true);
  assert.strictEqual(r.by, undefined);
});

test("K-03 写者事件乱序：按 at 选取最近写者，不因较早事件行提前终止检索", () => {
  const root = sandbox("k03-order");
  const file = join(root, "order.txt");
  writeFileSync(file, "v1\n");
  FileLockModel.of().noteRead(root, "me", file);
  const now = Date.now();
  // 多进程并发追加时行序可能与 at 不同：较晚的 other 写事件排在较早的 me 写事件之前。
  LedgerModel.of().recordEvent(root, "tool", {
    at: new Date(now + 6_000).toISOString(),
    tool: "Edit", worker: "other", lock: "held", mode: "write", paths: [file],
  });
  LedgerModel.of().recordEvent(root, "tool", {
    at: new Date(now + 5_000).toISOString(),
    tool: "Edit", worker: "me", lock: "held", mode: "write", paths: [file],
  });
  writeFileSync(file, "v2\n");
  const r = FileLockModel.of().checkStale(root, "me", file);
  assert.strictEqual(r.stale, true);
  assert.strictEqual(r.by, "other");
});

test("K-03 本进程写入后超出宽限又被外部改动：不归因于本进程", () => {
  const root = sandbox("k03-grace");
  const file = join(root, "grace.txt");
  writeFileSync(file, "v1\n");
  FileLockModel.of().noteRead(root, "12-P1", file);
  const now = Date.now();
  LedgerModel.of().recordEvent(root, "tool", {
    at: new Date(now + 200).toISOString(),
    tool: "Edit", worker: "12-P1", lock: "held", mode: "write", paths: [file],
  });
  writeFileSync(file, "v2\n");
  // 本进程写入完成 60 秒后，用户手工修改文件（无写事件）。
  const external = new Date(now + 60_000);
  utimesSync(file, external, external);
  const r = FileLockModel.of().checkStale(root, "12-P1", file);
  assert.strictEqual(r.stale, true, "本进程写入后又被外部改动，不能视为本进程写入结果");
  assert.strictEqual(r.by, undefined);
});

test("K-03 旧读记录缺少 at：无法确认写事件发生在读取之后，不归因于本进程", () => {
  const root = sandbox("k03-noat");
  const file = join(root, "old.txt");
  writeFileSync(file, "v1\n");
  const readPath = locks.reads(root);
  mkdirSync(dirname(readPath), {recursive: true});
  appendFileSync(readPath, `${JSON.stringify({path: file, holder: "me", mtime: 1, size: 2, sha: "legacy"})}\n`);
  LedgerModel.of().recordEvent(root, "tool", {
    at: new Date(Date.now() + 1_000).toISOString(),
    tool: "Edit", worker: "me", lock: "held", mode: "write", paths: [file],
  });
  writeFileSync(file, "v2\n");
  const r = FileLockModel.of().checkStale(root, "me", file);
  assert.strictEqual(r.stale, true);
});

/* ---------- K-04 孤儿守卫的目标判据 ---------- */

test("K-04 只有“运行中、pid 有效、非本进程且非监工、仍存活”才可结束", () => {
  const live = process.ppid;
  const rec = (status) => ({status, pid: live});

  assert.strictEqual(isOwnedLiveTarget(rec("running"), live, 1), true);
  assert.strictEqual(isOwnedLiveTarget(rec("starting"), live, 1), true);
  assert.strictEqual(isOwnedLiveTarget(rec("exited"), live, 1), false);
  assert.strictEqual(isOwnedLiveTarget(rec("done"), live, 1), false);
  assert.strictEqual(isOwnedLiveTarget(null, live, 1), false);
  assert.strictEqual(isOwnedLiveTarget(rec("running"), 0, 1), false);
  assert.strictEqual(isOwnedLiveTarget(rec("running"), -1, 1), false);
  assert.strictEqual(isOwnedLiveTarget(rec("running"), process.pid, 1), false);
  assert.strictEqual(isOwnedLiveTarget(rec("running"), live, live), false);
  /* 目标已退出：存活检查是最后一项，前面全真也返回 false。 */
  assert.strictEqual(isOwnedLiveTarget({status: "running", pid: 999_999}, 999_999, 1), false);
});

/* ---------- K-05 分道占用判据 ---------- */

test("K-05 有分片比分片、无分片比派单 id", () => {
  const visible = {status: "running", shard: "s1", dispatch: "1-1", mode: "visible", pid: 999_999};
  assert.strictEqual(PreemptService.of().occupiesLane(visible, {id: "1-2", shard: "s1"}), true);
  assert.strictEqual(PreemptService.of().occupiesLane(visible, {id: "1-2", shard: "s2"}), false);
  /* 无分片的单只看派单 id，不比分片字段。 */
  assert.strictEqual(PreemptService.of().occupiesLane(visible, {id: "1-1", shard: ""}), true);
  assert.strictEqual(PreemptService.of().occupiesLane(visible, {id: "1-2", shard: ""}), false);
});

test("K-05 非存活进程、后台且 pid 已退出：均不占道", () => {
  assert.strictEqual(PreemptService.of().occupiesLane({status: "exited", shard: "s1", mode: "visible"}, {
    id: "x",
    shard: "s1"
  }), false);
  assert.strictEqual(PreemptService.of().occupiesLane({status: "done", shard: "s1", mode: "visible"}, {
    id: "x",
    shard: "s1"
  }), false);
  assert.strictEqual(
    PreemptService.of().occupiesLane({status: "running", shard: "s1", mode: "background", pid: 999_999}, {
      id: "x",
      shard: "s1"
    }),
    false,
  );
  /* 后台但 pid 仍存活：算占道。 */
  assert.strictEqual(
    PreemptService.of().occupiesLane({status: "running", shard: "s1", mode: "background", pid: process.ppid}, {
      id: "x",
      shard: "s1"
    }),
    true,
  );
});

/* ---------- K-06 / K-09 暂停与活单集合 ---------- */

test("K-06 暂停标记只在未了结的派单上成立", () => {
  const paused = (status) => ({status, paused_at: new Date().toISOString()});
  assert.strictEqual(isHeldUnsettled(paused("open")), true);
  assert.strictEqual(isHeldUnsettled(paused("paused")), true);
  assert.strictEqual(isHeldUnsettled(paused("failed")), true);
  assert.strictEqual(isHeldUnsettled(paused("done")), false);
  assert.strictEqual(isHeldUnsettled(paused("closed")), false);
  assert.strictEqual(isHeldUnsettled({status: "open"}), false);
  /* 空白标记不是暂停：与 dispatchPaused 的 trim 规则一致。 */
  assert.strictEqual(isHeldUnsettled({status: "open", paused_at: "  "}), false);
  assert.strictEqual(DispatchReadsModel.of().dispatchPaused({paused_at: "  "}), false);
});

test("K-06 hasLiveWork：带暂停标记的已了结派单不阻塞调度", () => {
  const root = sandbox("k06-live");
  put(root, {id: "1-1", status: "done", paused_at: new Date().toISOString()});
  assert.strictEqual(LoopQueriesService.of().hasLiveWork(root), false);

  put(root, {id: "2-1", status: "open", paused_at: new Date().toISOString()});
  assert.strictEqual(LoopQueriesService.of().hasLiveWork(root), true);
});

test("K-09 冻结集合与补派集合互不相同", () => {
  for (const s of ["open", "claimed", "reported", "review"]) assert.strictEqual(needsFreeze({status: s}), true, s);
  for (const s of ["done", "canceled", "failed", "paused"]) assert.strictEqual(needsFreeze({status: s}), false, s);
  assert.strictEqual(needsFreeze({status: "done", paused_at: new Date().toISOString()}), false);

  // reported 是已申报待裁决的进行中单：漏判会让补派扫描把该链当成无活单，从旧失败单重复派生。
  for (const s of ["open", "claimed", "reported", "review", "done", "canceled"]) {
    assert.strictEqual(chainHasOutcomeOrLive({status: s}), true, s);
  }
  // failed 是补派触发源；paused 不是合法状态（暂停是 paused_at 标记），未知状态不得误判为存活。
  for (const s of ["failed", "paused"]) {
    assert.strictEqual(chainHasOutcomeOrLive({status: s}), false, s);
  }
});

/* ---------- K-07 必填校验 ---------- */

test("K-07 缺 id 与 shard：各动作的提示语保持原样", () => {
  const root = sandbox("k07");
  assert.throws(() => CommandRouterService.of().runCommand(root, {action: "promote"}), (e) => e.code === "bad_request" && e.message === "id 必填");
  assert.throws(
    () => CommandRouterService.of().runCommand(root, {action: "takeover"}),
    (e) => e.code === "bad_request" && e.message === "id 或 shard 必填",
  );

  for (const action of ["wake", "cancel", "stop-worker", "worker-model"]) {
    assert.throws(
      () => CommandRouterService.of().runCommand(root, {action}),
      (e) => e.code === "bad_request" && e.message === "id 必填",
      action,
    );
  }
});

test("K-07 给了 shard：不再命中必填校验", () => {
  const root = sandbox("k07-shard");
  /* 该环境下 takeover 可能被后续步骤拒绝；此处仅核对未进入“id 或 shard 必填”分支。 */
  let failure = null;
  try {
    CommandRouterService.of().runCommand(root, {action: "takeover", shard: "s1"});
  } catch (e) {
    failure = e;
  }
  assert.notStrictEqual(failure?.message, "id 或 shard 必填");
});

/* ---------- K-16 线程分档 ---------- */

test("K-16 各状态逐一归桶，未知与原型键归入 bad", () => {
  /* 旧记录的 closed / superseded 在读入层已归一为 canceled，此处仅识别一套写法。 */
  const cases = {
    running: "run", starting: "run", claimed: "run",
    queued: "queue", open: "queue", suspended: "queue",
    paused: "paused",
    done: "done", finished: "done",
    canceled: "canceled",
  };
  for (const [status, bucket] of Object.entries(cases)) {
    assert.strictEqual(ThreadBucketService.of().bucketOfStatus(status), bucket, status);
  }
  /* 已结束的档由结束码决定；没有记录可查的 exited 归异常，不默认已完成。 */
  assert.strictEqual(ThreadBucketService.of().bucketOfStatus("exited"), "bad");
  assert.strictEqual(ThreadBucketService.of().bucketOfStatus("nope"), "bad");
  assert.strictEqual(ThreadBucketService.of().bucketOfStatus("__proto__"), "bad");
  assert.strictEqual(ThreadBucketService.of().bucketOfStatus("constructor"), "bad");
  assert.strictEqual(ThreadBucketService.of().bucketOfStatus(undefined), "bad");
});

/* ---------- K-17 分片定位的状态集合 ---------- */

test("K-17 分片定位识别 open / claimed / review / failed，不识别 reported", () => {
  const root = sandbox("k17");
  put(root, {id: "1-1", shard: "s1", status: "reported"});
  assert.strictEqual(TakeoverService.of().cancelTask(root, "shard:s1"), null, "reported 不应被分片定位到");

  const done = sandbox("k17-failed");
  put(done, {id: "2-1", shard: "s2", status: "failed"});
  const r = TakeoverService.of().cancelTask(done, "shard:s2", {by: "user"});
  assert.ok(r, "failed 应当能按分片定位");
  assert.strictEqual(r.from, "failed");
});

/* ---------- K-18 心跳摘要的事件分组 ---------- */

test("K-18 心跳超时、判定失败、重派三组互斥且计数正确", () => {
  const root = sandbox("k18");
  const at = new Date().toISOString();
  const events = [
    {event: "worker_gone", stale: true},
    {event: "worker_gone", stale: false},
    {event: "worker_killed"},
    {event: "worker_looping_killed"},
    {event: "dispatch_orphan"},
    {event: "dispatch_retry"},
    {event: "dispatch_forced_finished"},
    {event: "redispatch_capped"},
    {event: "stalled"},
    {event: "something_else"},
  ];
  for (const e of events) LedgerModel.of().recordEvent(root, e.event, {at, at_ts: Date.now() / 1000, ...e});

  const note = ViewsService.of().buildSupervisorStatus(root).heartbeat_note;
  assert.match(note, /心跳超时 1/);
  assert.match(note, /判定失败 2/);
  assert.match(note, /重派 5/);
  assert.match(note, /近 6 小时/);
});
