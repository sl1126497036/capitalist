/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {WorkerRegistryService} = require("../dist/service/worker/WorkerRegistryService.js");
const {DirectiveRefRules} = require("../dist/model/rules/DirectiveRefRules.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-wno-"));
  RootInitModel.of().createTaskRoot({target: "进程编号测试", policySpec: "minimal", root: base});
  return base;
}

test("新进程 id 是纯数字，且自增不重复", () => {
  const root = sandbox();
  const a = WorkerRegistryService.of().newWorkerId(root);
  const b = WorkerRegistryService.of().newWorkerId(root);
  assert.match(a, /^\d+$/, `进程号应是纯数字：${a}`);
  assert.match(b, /^\d+$/);
  assert.notEqual(a, b, "两次分配不能重复编号");
  assert.equal(Number(b), Number(a) + 1, "自增必须连续");
});

test("跳过已被占用的号，不复用记录里已存在的进程", () => {
  const root = sandbox();
  const first = WorkerRegistryService.of().newWorkerId(root);
  /* 构造一个“这个名字已写入台账”的情形。 */
  WorkersModel.of().saveWorker(root, {
    id: String(Number(first) + 1),
    host: "codebuddy",
    pid: process.pid,
    session: "x",
    dispatch: "",
    stage: "S0",
    shard: "",
    started_at: new Date().toISOString(),
    heartbeat_at: new Date().toISOString(),
    heartbeat_ts: Date.now() / 1000,
    status: "running",
    log: "",
  });
  const next = WorkerRegistryService.of().newWorkerId(root);
  assert.equal(Number(next), Number(first) + 2, "占用的号要跳过");
});

test("进程判定只认新的 N-Pn 进程号", () => {
  assert.equal(DirectiveRefRules.of().isWorkerRef("1-P1"), true);
  assert.equal(DirectiveRefRules.of().isWorkerRef("77-P3"), true);
  /* 纯数字与任务号、派单 id 都不是进程，避免形态混淆。 */
  assert.equal(DirectiveRefRules.of().isWorkerRef("1"), false);
  assert.equal(DirectiveRefRules.of().isWorkerRef("#77"), false);
  assert.equal(DirectiveRefRules.of().isWorkerRef("D-mw1uokpxhw0"), false);
  assert.equal(DirectiveRefRules.of().isWorkerRef("u1/xkpxhw0"), false);
});
