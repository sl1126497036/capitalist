/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchTreeRules} = require("../dist/model/rules/DispatchTreeRules.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {PreemptModel} = require("../dist/model/dispatch/PreemptModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-queue-"));
  RootInitModel.of().createTaskRoot({target: "插队语义测试", policySpec: "minimal", root: base});
  return base;
}

function put(root, id, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date().toISOString(),
    stage: "S0",
    shard: "",
    action: `做 ${id}`,
    status: "open",
    ...extra,
  });
}

function read(root, id) {
  return DispatchReadsModel.of().readDispatches(root).find((d) => d.id === id);
}

function order(root) {
  return DispatchTreeRules.of().openQueue(root).map((d) => d.id);
}

test("插队只写 front_at，不是立即执行", () => {
  const root = sandbox();
  put(root, "D-a");
  put(root, "D-b");

  const r = DispatchWriteModel.of().frontDispatch(root, "D-b");
  assert.ok(r, "排队中的派单应能插队");
  const d = read(root, "D-b");
  assert.ok(d.front_at, "应写 front_at");
  assert.equal(d.promoted_at, undefined, "不应写入 promoted_at，否则会被当作立即执行去腾槽");
  assert.equal(PreemptModel.of().isImmediate(d), false, "插队的派单不应被判定为立即执行");
});

test("插队的派单排在普通派单与 urgent 派单之前", () => {
  const root = sandbox();
  put(root, "D-normal");
  put(root, "D-urgent", {urgent: true});
  put(root, "D-front");

  DispatchWriteModel.of().frontDispatch(root, "D-front");
  assert.deepEqual(order(root), ["D-front", "D-urgent", "D-normal"]);
});

test("立即执行（promote）优先于插队的派单", () => {
  const root = sandbox();
  put(root, "D-front");
  put(root, "D-now");
  DispatchWriteModel.of().frontDispatch(root, "D-front");
  DispatchWriteModel.of().promoteDispatch(root, "D-now");

  assert.deepEqual(order(root), ["D-now", "D-front"]);
  assert.equal(PreemptModel.of().isImmediate(read(root, "D-now")), true);
});

test("正运行中的派单不能插队：需要抢占时用立即执行", () => {
  const root = sandbox();
  put(root, "D-run", {status: "claimed"});
  assert.equal(DispatchWriteModel.of().frontDispatch(root, "D-run"), null, "claimed 的派单无法插队");
});

test("让位的派单按 yield_rank 恢复，不会退至队尾", () => {
  const root = sandbox();
  put(root, "D-y1", {urgent: true, yield_rank: 1});
  put(root, "D-y2", {urgent: true, yield_rank: 2});
  put(root, "D-new", {urgent: true});

  assert.deepEqual(order(root), ["D-y1", "D-y2", "D-new"]);
});

test("让位恢复的派单排在插队与新建派单之前，仅次于手动置顶", () => {
  const root = sandbox();
  put(root, "D-r1");
  put(root, "D-r2");
  put(root, "D-front");
  DispatchWriteModel.of().frontDispatch(root, "D-front");

  PreemptModel.of().markYielded(root, ["D-r1", "D-r2"], "D-now");
  PreemptModel.of().releaseYielded(root, "D-now");

  /* 恢复之后再新建的插队单与普通单都排在恢复单后面，恢复单不退至队尾。 */
  put(root, "D-new", {urgent: true});
  put(root, "D-newer");
  assert.deepEqual(order(root), ["D-r1", "D-r2", "D-front", "D-new", "D-newer"]);

  /* 手动置顶仍然压过恢复单。 */
  DispatchWriteModel.of().promoteDispatch(root, "D-newer");
  assert.deepEqual(order(root), ["D-newer", "D-r1", "D-r2", "D-front", "D-new"]);
});

test("让位期间（yielded_at 仍存在）不算恢复组，仍按当时队列顺序排", () => {
  const root = sandbox();
  put(root, "D-a");
  put(root, "D-b", {urgent: true});
  PreemptModel.of().markYielded(root, ["D-a", "D-b"], "D-now");

  /* D-a 带序号但仍保留 yielded_at：不进恢复档，urgent 的 D-b 仍排在该派单前面。 */
  assert.deepEqual(order(root), ["D-b", "D-a"]);
});
