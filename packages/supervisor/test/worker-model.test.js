/**
 * 工作进程换模型：作用于单，不作用于进程。
 *
 * 回归的是三条用户可见的行为：
 *   1. 没有运行中的进程也能切换，模型记在该派单上，下一轮拉起时使用该模型；
 *   2. 已结束的单也能切，为重开与追问准备；找不到单才拒绝；
 *   3. 有进程时不打断这一轮，只登记，避免执行一次切换就丢失正在产出的结果。
 */

const test = require("node:test");
const {CommandRouterService} = require("../dist/service/board/command/CommandRouterService.js");
const {WorkerModelSwapModel} = require("../dist/model/record/WorkerModelSwapModel.js");
const assert = require("node:assert");
const {existsSync, mkdtempSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-worker-model-"));
  RootInitModel.of().createTaskRoot({target: "换模型", policySpec: "minimal", root, supervisor: false});
  return root;
}

function makeDispatch(root, {id = "1-1", status = "open"} = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date().toISOString(),
    stage: "build",
    action: "做点事",
    status,
    shard: "s1",
  });
  return id;
}

function makeWorker(root, {id = "1", dispatch = "1-1", status = "running"} = {}) {
  /* 必须使用 registerWorker：listWorkers 按索引取 id，只写记录文件等于没登记。 */
  WorkersModel.of().registerWorker(root, {
    id,
    host: "codebuddy",
    pid: 0,
    session: id,
    dispatch,
    shard: "s1",
    stage: "build",
    started_at: new Date().toISOString(),
    heartbeat_at: new Date().toISOString(),
    heartbeat_ts: Date.now(),
    status,
    log: "",
  });
  return id;
}

function switchModel(root, body) {
  return CommandRouterService.of().runCommand(root, {action: "worker-model", ...body});
}

test("无运行中的进程也能切换：模型记在派单上，下一轮拉起时生效", () => {
  const root = sandbox();
  const id = makeDispatch(root);

  const r = switchModel(root, {id, model: "glm-5.3"});
  assert.equal(r.ok, true, JSON.stringify(r));

  const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id);
  assert.equal(d.model, "glm-5.3");
  assert.equal(d.model_by, "user", "标记用户显式指定，补派才沿用");
  assert.equal(
    existsSync(WorkerModelSwapModel.of().workerModelPath(root)),
    false,
    "不再写按分片消费的旧文件：该文件在拉起时优先于派单上的值",
  );
});

test("已结束的派单也能切，为重开与追问准备", () => {
  const root = sandbox();
  const id = makeDispatch(root, {status: "closed"});

  const r = switchModel(root, {id, model: "hy4std"});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id).model, "hy4std");

  /* 切回默认：清除模型与回退档，保留“用户已指定”的标记，避免补派沿用更早的切换值。 */
  const cleared = switchModel(root, {id, model: ""});
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id);
  assert.equal(d.model, undefined);
  assert.equal(d.model_by, "user");
});

test("有进程时不打断这一轮：只登记，进程记录不动", () => {
  const root = sandbox();
  const id = makeDispatch(root);
  const wid = makeWorker(root, {status: "running"});

  const r = switchModel(root, {id: wid, model: "deepseek-v4.1-flash"});
  assert.equal(r.ok, true, JSON.stringify(r));

  const w = WorkersModel.of().loadWorker(root, wid);
  assert.equal(w.status, "running", "正在执行的这一轮不能被中断");
  assert.equal(w.exit_code, undefined, "未经过结束进程的路径");
  assert.match(String(r.effective || ""), /当前这一轮仍用原模型/);

  assert.equal(DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id).model, "deepseek-v4.1-flash");
});

test("未找到派单时抛 target_missing，不再以“没有运行中的进程”为由", () => {
  const root = sandbox();
  assert.throws(
    () => switchModel(root, {id: "9-9", model: "glm-5.3"}),
    (e) => e.code === "target_missing" && e.message.includes("找不到这个派单"),
  );
});

test("旧的分片文件会被清理：否则拉起时覆盖刚写入的模型", () => {
  const root = sandbox();
  const id = makeDispatch(root);
  /* 旧版本写下的待生效请求，与这张单同分片。 */
  WorkerModelSwapModel.of().setWorkerModel(root, "s1", "glm-5.3");

  const r = switchModel(root, {id, model: "hy4std"});
  assert.equal(r.ok, true, JSON.stringify(r));
  /* 不直接断言文件已删：受限环境下不允许删除文件，此时用空值作废，效果相同。 */
  assert.equal(WorkerModelSwapModel.of().takeWorkerModel(root, "s1"), "", "拉起时不能再取到旧模型");
  assert.equal(DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id).model, "hy4std");
});

test("清理只涉及本分片：其他分片的待生效设定保留", () => {
  const root = sandbox();
  const id = makeDispatch(root);
  WorkerModelSwapModel.of().setWorkerModel(root, "s2", "glm-5.3");

  const r = switchModel(root, {id, model: "hy4std"});
  assert.equal(r.ok, true, JSON.stringify(r));
  /* 直接读文件：takeWorkerModel 的消费语义依赖删除成功，受限环境下无法验证文件是否仍存在。 */
  const kept = JSON.parse(readFileSync(WorkerModelSwapModel.of().workerModelPath(root), "utf8"));
  assert.equal(kept.model, "glm-5.3", "其他会话的设定不应被本次清理");
  assert.equal(kept.shard, "s2");
});
