/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 上报后无人裁决的退回规则。
 *
 * 该链路曾形成活锁：判定降级为人工提问后，派单停留在 reported，`sweepReported` 每十分钟将其
 * 退回队列，调度层再启动一个进程重复同一事项。此处固定两处收口：挂有未答问题的派单不退回、
 * 同一单退回次数到顶后停在 reported。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel, STALE_SWEEP_LIMIT} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-stale-sweep-"));
  RootInitModel.of().createTaskRoot({target: "退回重派", policySpec: "minimal", root});
  return root;
}

function put(root, id, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date(Date.now() - 60_000).toISOString(),
    shard: id,
    action: `做 ${id}`,
    status: "open",
    ...extra,
  });
}

function rowOf(root, id) {
  return DispatchReadsModel.of().readDispatches(root).find((d) => d.id === id);
}

// 上报时刻一律给过去时间；maxAgeMs 取 0 时任何已上报表都算超时。
const PAST = new Date(Date.now() - 60 * 60_000).toISOString();

test("挂着未答问题的派单不退回重派", () => {
  const root = sandbox();
  put(root, "D-ask", {status: "reported", reported_at: PAST});
  InboxModel.of().appendAsk(root, {
    question: "这张单要再重做一次吗",
    shard: "D-ask",
    dispatch: "D-ask",
    by: "supervisor",
  });
  const got = DispatchWriteModel.of().sweepReported(root, {maxAgeMs: 0, awaiting: new Set(["D-ask"])});
  assert.deepStrictEqual(got, {reopened: [], capped: []});
  assert.strictEqual(rowOf(root, "D-ask").status, "reported", "等人工处理的派单保持 reported，不起新进程");
  assert.strictEqual(rowOf(root, "D-ask").stale_sweeps, undefined, "跳过的不计退回次数");
});

test("退回次数到顶后停在 reported，交人工裁决", () => {
  const root = sandbox();
  put(root, "D-x", {status: "reported", reported_at: PAST});
  for (let i = 1; i <= STALE_SWEEP_LIMIT; i += 1) {
    const got = DispatchWriteModel.of().sweepReported(root, {maxAgeMs: 0});
    assert.strictEqual(got.reopened.length, 1, `第 ${i} 次仍在额度内，退回排队`);
    assert.strictEqual(got.capped.length, 0);
    assert.strictEqual(rowOf(root, "D-x").status, "open");
    DispatchWriteModel.of().markReported(root, "D-x", "再报一次");
  }
  const got = DispatchWriteModel.of().sweepReported(root, {maxAgeMs: 0});
  assert.strictEqual(got.capped.length, 1, "超出额度交给调用方转人工");
  assert.strictEqual(got.reopened.length, 0);
  const row = rowOf(root, "D-x");
  assert.strictEqual(row.status, "reported", "不再退回，以免再次拉起进程重复同一轮");
  assert.strictEqual(row.stale_sweeps, STALE_SWEEP_LIMIT + 1);
});

test("退回不在派单上写说明：该说明会带入下一轮的待裁决中", () => {
  const root = sandbox();
  put(root, "D-n", {status: "reported", reported_at: PAST});
  DispatchWriteModel.of().sweepReported(root, {maxAgeMs: 0});
  assert.strictEqual(rowOf(root, "D-n").note, undefined, "退回只记次数与事件，不在记录里留说明");
  assert.strictEqual(rowOf(root, "D-n").stale_sweeps, 1);
});
