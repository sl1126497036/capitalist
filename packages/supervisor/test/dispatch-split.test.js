/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 拆分后的四份文件各自可用：锁、插话、接管、进程控制。
 *
 * 不是重复测业务，而是钉住“拆出去以后导出面与行为都还在”：
 * 结构守卫只保证文件存在与行数，导出面的缺失只有运行时才暴露。
 */

const test = require("node:test");
const assert = require("node:assert");
const {spawn} = require("node:child_process");

// 哑进程仅用于占位，测试结束必须清理，否则每跑一次测试就多一个常驻 node。
const spawned = [];
test.after(() => {
  for (const c of spawned) {
    try {
      c.kill("SIGKILL");
    } catch {
      /* 已经退出 */
    }
  }
});
const fs = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DirLockModel} = require("../dist/model/record/DirLockModel.js");
const {DirectiveRefRules} = require("../dist/model/rules/DirectiveRefRules.js");
const {TakeoverModel} = require("../dist/model/dispatch/TakeoverModel.js");
const {TakeoverService} = require("../dist/service/loop/TakeoverService.js");
const {WorkerControlService} = require("../dist/service/worker/WorkerControlService.js");

function sandbox() {
  const base = fs.mkdtempSync(join(tmpdir(), "capitalist-split-"));
  RootInitModel.of().createTaskRoot({target: "拆分文件测试", policySpec: "minimal", root: base});
  return base;
}

function put(root, id, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date().toISOString(),
    stage: "S0",
    shard: id,
    action: `做 ${id}`,
    status: "open",
    ...extra,
  });
}

test("目录锁：返回回调结果，异常也会释放锁目录", () => {
  const root = sandbox();
  const file = join(root, "sample.jsonl");

  const ok = DirLockModel.of().withFileLock(file, () => 42);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.value, 42);
  assert.strictEqual(fs.existsSync(`${file}.lock`), false, "正常返回后锁目录要删除");

  assert.throws(() =>
    DirLockModel.of().withFileLock(file, () => {
      throw new Error("boom");
    }),
  );
  assert.strictEqual(fs.existsSync(`${file}.lock`), false, "抛错也要释放锁，否则整条写路径卡死");
});

test("插话：分类标签与会话键判定仍从新模块导出", () => {
  assert.deepStrictEqual(DirectiveRefRules.of().splitDirectiveTag("[ui] 改按钮"), {tag: "ui", body: "改按钮"});
  assert.deepStrictEqual(DirectiveRefRules.of().splitDirectiveTag("没有标签"), {tag: "", body: "没有标签"});
  assert.strictEqual(DirectiveRefRules.of().laneKeyOf({shard: "S1"}), "s1");
  assert.strictEqual(DirectiveRefRules.of().laneKeyOf({id: "2-3"}), "x2-3");
  assert.strictEqual(DirectiveRefRules.of().isWorkerRef("2-P1"), true);
  assert.strictEqual(DirectiveRefRules.of().isWorkerRef("2-1"), false);
});

test("接管：接管与交还只改接管文件，重复接管不叠加条目", () => {
  const root = sandbox();
  TakeoverService.of().takeoverShard(root, {shard: "S1", reason: "用户手动接管"});
  assert.strictEqual(TakeoverModel.of().isHeld(root, "S1"), true);
  assert.strictEqual(TakeoverModel.of().isHeld(root, "S2"), false);

  TakeoverService.of().takeoverShard(root, {shard: "S1", reason: "再次接管"});
  assert.strictEqual(TakeoverModel.of().readTakeover(root).items.filter((i) => i.active).length, 1, "同一分片不应留两条生效条目");

  const {released} = TakeoverService.of().releaseShard(root, "S1");
  assert.deepStrictEqual(released, ["S1"]);
  assert.strictEqual(TakeoverModel.of().isHeld(root, "S1"), false);
});

test("接管编排：取消一张排队派单后冻住对应分片，答复带上原状态", () => {
  const root = sandbox();
  put(root, "D-1", {shard: "S9"});

  const r = TakeoverService.of().cancelTask(root, "D-1", {reason: "用户手动取消", by: "user"});
  assert.ok(r, "应找到对应派单");
  assert.strictEqual(r.from, "open");
  assert.strictEqual(r.killed, false, "排队派单没有进程可杀");
  const row = DispatchReadsModel.of().readDispatches(root)[0];
  assert.strictEqual(row.status, "canceled");
  assert.strictEqual(row.by, "user", "取消要记下是谁做的");
  assert.strictEqual(r.held, true, "分片没有其他未结派单，应一并冻住");
  assert.strictEqual(TakeoverModel.of().isHeld(root, "S9"), true);
});

test("进程控制：中断工作进程，进程记退出、派单按用户取消收尾", async () => {
  const root = sandbox();
  put(root, "D-w", {status: "claimed", worker: "W-1", shard: "S1"});
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio: "ignore"});
  spawned.push(child);
  child.unref();
  const now = new Date().toISOString();
  WorkersModel.of().saveWorker(root, {
    id: "W-1",
    host: "custom",
    pid: child.pid,
    session: "W-1",
    dispatch: "D-w",
    stage: "S0",
    shard: "S1",
    started_at: now,
    heartbeat_at: now,
    heartbeat_ts: Date.now() / 1000,
    status: "running",
    log: join(root, ".capitalist", "workers", "W-1", "output.log"),
    mode: "background",
  });

  const r = WorkerControlService.of().stopWorker(root, "W-1");
  assert.ok(r, "应找到进程记录");
  assert.strictEqual(r.id, "W-1");
  assert.strictEqual(r.killed, true, "运行中的进程要收到 SIGTERM");
  assert.strictEqual(WorkersModel.of().loadWorker(root, "W-1").status, "exited");
  const row = DispatchReadsModel.of().readDispatches(root)[0];
  assert.strictEqual(row.status, "canceled", "中断即取消，不再按失败结束");
  assert.strictEqual(row.by, "user", "中断属于用户操作");
  assert.strictEqual(WorkerControlService.of().stopWorker(root, "W-none"), null);
});
