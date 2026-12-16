/**
 * 失败裁决和退避等待期间仍属于未完成调度工作，待命阶段不能提前停摆。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DispatchPatchModel} = require("../dist/model/dispatch/DispatchPatchModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {LoopQueriesService} = require("../dist/service/loop/LoopQueriesService.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-recovery-pending-"));
  RootInitModel.of().createTaskRoot({target: "失败恢复待办", policySpec: "minimal", root});
  return root;
}

function putFailed(root, id, verdict) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: "2026-12-15T10:00:00.000Z",
    done_at: "2026-12-15T10:00:01.000Z",
    stage: "S0",
    shard: id,
    action: `执行 ${id}`,
    status: "failed",
    lineage: id,
    retry_verdict: verdict,
  });
}

function hasPendingWork(root) {
  return LoopQueriesService.of().hasPendingWork(root, TaskStateModel.of().load(root));
}

test("失败裁决仍在进行时不算空闲", () => {
  const root = sandbox();
  putFailed(root, "1-1", "pending");

  assert.equal(hasPendingWork(root), true);
});

test("已判定重试但仍在退避窗口时不算空闲", () => {
  const root = sandbox();
  putFailed(root, "1-1", "retry");

  assert.equal(hasPendingWork(root), true);
});

test("失败链已有取消结果后不再占用待命判断", () => {
  const root = sandbox();
  putFailed(root, "1-1", "retry");
  DispatchPatchModel.of().patchDispatch(root, "1-1", {status: "canceled"});

  assert.equal(hasPendingWork(root), false);
});
