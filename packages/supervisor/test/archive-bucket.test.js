/**
 * 分档清空：清哪一档只动哪一档。
 *
 * 这里遵循三条判据：
 *   1. 分档只有一处来源（`taskBucket`），计数与列表归入同一档；
 *   2. 清空范围由档内线程决定，清空“已取消”档不得连带移除“已完成”档；
 *   3. 单卡清除仅影响该卡。
 *
 * 出现过的线上问题：清空已取消档时，后端按派单状态 `isSettled` 归档，已完成的派单一并被移走。
 */

const {IdMapModel} = require("../dist/model/record/IdMapModel.js");
const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, existsSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {NewDispatchModel} = require("../dist/model/dispatch/NewDispatchModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");

const {workers} = require("../dist/model/record/PathLayoutModel.js");
const {board} = require("../dist/model/record/PathLayoutModel.js");
const {ArchiveService} = require("../dist/service/context/ArchiveService.js");
const {ThreadsService} = require("../dist/service/board/thread/ThreadsService.js");
const {ThreadBucketService} = require("../dist/service/board/thread/ThreadBucketService.js");
const {RemoveScopeService} = require("../dist/service/board/thread/RemoveScopeService.js");
const {CommandRouterService} = require("../dist/service/board/command/CommandRouterService.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-bucket-"));
  for (const d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive"]) {
    mkdirSync(join(root, ".capitalist", d), {recursive: true});
  }
  return root;
}

function dropRoot(root) {
  try {
    require("node:fs").rmSync(root, {recursive: true, force: true});
  } catch {
    /* 删除 shim 可能拦下清理 */
  }
}

/** 建一张派单，返回 id。 */
function put(root, id, shard, extra = {}) {
  NewDispatchModel.of().commitDispatch(
    root,
    NewDispatchModel.of().composeDispatch({
      id,
      shard,
      title: id,
      action: `做 ${id}`,
      status: extra.status ?? "open",
      source: "adhoc",
      attempt: 1,
    }),
  );
  return id;
}

function addWorker(root, id, dispatchId, shard, status) {
  const dir = workers.of(root, id);
  mkdirSync(dir, {recursive: true});
  const now = new Date().toISOString();
  WorkersModel.of().registerWorker(root, {
    id,
    host: "test",
    pid: 4321,
    session: id,
    dispatch: dispatchId,
    shard,
    stage: "S0",
    started_at: now,
    heartbeat_at: now,
    heartbeat_ts: Date.now() / 1000,
    status,
    log: join(dir, "output.log"),
  });
}

/** 一张已完成、一张已取消、一张运行中，三档互不重叠。 */
function buildThreeBuckets(root) {
  put(root, "D-done", "s1");
  DispatchWriteModel.of().claimDispatch(root, "D-done", "1-P1");
  DispatchWriteModel.of().settle(root, "D-done", "done");
  addWorker(root, "1-P1", "D-done", "s1", "exited");

  put(root, "D-cancel", "s2");
  DispatchWriteModel.of().claimDispatch(root, "D-cancel", "1-P2");
  DispatchWriteModel.of().cancelDispatch(root, "D-cancel", "用户取消", "user");
  addWorker(root, "1-P2", "D-cancel", "s2", "exited");

  put(root, "D-run", "s3");
  DispatchWriteModel.of().claimDispatch(root, "D-run", "1-P3");
  addWorker(root, "1-P3", "D-run", "s3", "running");
}

test("分档只有一处来源：计数与会话的 bucket 一致", () => {
  const root = sandbox();
  try {
    buildThreeBuckets(root);
    const threads = ThreadsService.of().buildThreads(root);
    const byBucket = Object.fromEntries(threads.map((t) => [t.id, t.bucket]));
    assert.equal(byBucket["s1"], "done");
    assert.equal(byBucket["s2"], "canceled");
    assert.equal(byBucket["s3"], "run");

    const counts = ThreadBucketService.of().taskCountsOf(threads);
    assert.equal(counts.done, 1);
    assert.equal(counts.canceled, 1);
    assert.equal(counts.running, 1);
    assert.equal(counts.total, 3);
  } finally {
    dropRoot(root);
  }
});

test("结局只看结束码，进程已退不再直接算已完成", () => {
  assert.equal(ThreadBucketService.of().bucketOfEnd("done"), "done");
  assert.equal(ThreadBucketService.of().bucketOfEnd("canceled"), "canceled");
  assert.equal(ThreadBucketService.of().bucketOfEnd("failed"), "bad");
  assert.equal(ThreadBucketService.of().bucketOfEnd("retry"), "queue");
  /* 无派单记录可查时按进程状态回退，exited 归为异常，不再默认已完成。 */
  assert.equal(ThreadBucketService.of().bucketOfStatus("exited"), "bad");
  assert.equal(ThreadBucketService.of().bucketOfStatus("running"), "run");
});

test("清空已取消只移走已取消的派单与进程", () => {
  const root = sandbox();
  try {
    buildThreeBuckets(root);
    const scope = RemoveScopeService.of().removeScopeOfBucket(root, "canceled");
    assert.equal(scope.keys.length, 1, "范围仅包含指定的已取消卡");
    assert.deepEqual(scope.dispatches, ["D-cancel"]);
    assert.deepEqual(scope.workers, ["1-P2"]);

    const r = ArchiveService.of().archiveRecords(root, {dispatchIds: scope.dispatches, workerIds: scope.workers});
    assert.equal(r.dispatches, 1);
    assert.equal(r.workers, 1);

    const left = DispatchReadsModel.of().readDispatches(root).map((d) => d.id).sort();
    assert.deepEqual(left, ["D-done", "D-run"], "已完成的派单与运行中的派单必须留在记录中");
    assert.ok(existsSync(workers.of(root, "1-P1")), "已完成的进程目录不得移走");
    assert.ok(existsSync(workers.of(root, "1-P3")), "运行中的进程目录不得移走");
    assert.ok(!existsSync(workers.of(root, "1-P2")), "已取消的进程目录应已归档");
  } finally {
    dropRoot(root);
  }
});

test("清空已完成不动已取消", () => {
  const root = sandbox();
  try {
    buildThreeBuckets(root);
    const scope = RemoveScopeService.of().removeScopeOfBucket(root, "done");
    assert.deepEqual(scope.dispatches, ["D-done"]);
    ArchiveService.of().archiveRecords(root, {dispatchIds: scope.dispatches, workerIds: scope.workers});

    const left = DispatchReadsModel.of().readDispatches(root).map((d) => d.id).sort();
    assert.deepEqual(left, ["D-cancel", "D-run"]);
    assert.ok(existsSync(workers.of(root, "1-P2")), "已取消的进程目录不得移走");
  } finally {
    dropRoot(root);
  }
});

test("clear-threads 只接受已知档名，暂停档拒清", () => {
  const root = sandbox();
  try {
    buildThreeBuckets(root);
    assert.throws(
      () => CommandRouterService.of().runCommand(root, {action: "clear-threads", bucket: "bogus"}),
      (e) => e.code === "bad_request" && /bucket 取值非法/.test(e.message),
      "未知档名直接拒，不回落 all",
    );
    assert.throws(
      () => CommandRouterService.of().runCommand(root, {action: "clear-threads", bucket: "paused"}),
      (e) => e.code === "rule_rejected" && /暂停中的单请先唤醒或关闭/.test(e.message),
      "暂停档不提供按档清空",
    );

    const r = CommandRouterService.of().runCommand(root, {action: "clear-threads", bucket: "canceled"});
    assert.equal(r.ok, true);
    assert.equal(r.keys, 1);
    assert.match(String(r.effective), /已取消/);

    const left = DispatchReadsModel.of().readDispatches(root).map((d) => d.id).sort();
    assert.deepEqual(left, ["D-done", "D-run"], "答复与记录必须只改已取消档");
  } finally {
    dropRoot(root);
  }
});

test("单卡清除仅影响选中的一张", () => {
  const root = sandbox();
  try {
    buildThreeBuckets(root);
    const scope = RemoveScopeService.of().removeScopeOfKey(root, "s1");
    assert.deepEqual(scope.keys, ["s1"]);

    const r = CommandRouterService.of().runCommand(root, {action: "clear-thread", key: "s1"});
    assert.equal(r.ok, true);
    assert.equal(r.key, "s1");

    const marks = JSON.parse(readFileSync(board.cleared(root), "utf8"));
    assert.deepEqual(Object.keys(marks), ["s1"], "仅写入对应卡的标记");
    assert.equal(DispatchReadsModel.of().readDispatches(root).length, 3, "清除单张卡不搬派单，记录保持原样");
  } finally {
    dropRoot(root);
  }
});
