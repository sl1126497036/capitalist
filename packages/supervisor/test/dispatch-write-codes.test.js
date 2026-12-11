/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 写入口的三种失败码：目标不存在 / 台账被占用 / 规则拒绝。
 *
 * 覆盖写入口的返回约定：写入口只返回 `{ ok, code }`，不带 HTTP 状态码；
 * 状态迁移失败不写盘。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DispatchPatchModel} = require("../dist/model/dispatch/DispatchPatchModel.js");
const {DispatchModel} = require("../dist/model/record/DispatchModel.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-codes-"));
  RootInitModel.of().createTaskRoot({target: "写失败码测试", policySpec: "minimal", root: base});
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

test("目标不存在：mutateRow / setModel 都返回 target_missing，不建新行", () => {
  const root = sandbox();
  const row = DispatchModel.of().mutateRow(root, "nope", (cur) => ({...cur, note: "x"}));
  assert.strictEqual(row.ok, false);
  assert.strictEqual(row.code, "target_missing");

  const model = DispatchPatchModel.of().setModel(root, "nope", "glm-5.3-flash");
  assert.strictEqual(model.ok, false);
  assert.strictEqual(model.code, "target_missing");
  assert.strictEqual(DispatchReadsModel.of().readDispatches(root).length, 0, "失败时不得顺带写入一行");
});

test("记录被占用：无法取得锁时返回 conflict，且不写盘", () => {
  const root = sandbox();
  put(root, "D-a");
  /* 模拟另一个进程持锁：锁目录已存在且刚建，不在 10 秒残留阈值内。 */
  mkdirSync(`${DispatchReadsModel.of().dispatchPath(root)}.lock`);

  const r = DispatchModel.of().mutateRow(root, "D-a", (cur) => ({...cur, note: "不该写进去"}));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, "conflict");
  assert.match(r.message, /占用/);
  assert.strictEqual(DispatchReadsModel.of().readDispatches(root)[0].note, undefined);
});

test("规则拒绝：已终态的派单不能再 settle，返回 null 且状态不变", () => {
  const root = sandbox();
  put(root, "D-done", {status: "done"});

  assert.strictEqual(DispatchWriteModel.of().settle(root, "D-done", "failed", "重复结束"), null);
  assert.strictEqual(DispatchReadsModel.of().readDispatches(root)[0].status, "done", "终态不应被改写");
});

test("patchDispatch 只改字段：不存在的派单返回 false，已有派单保留其余字段", () => {
  const root = sandbox();
  put(root, "D-a");
  assert.strictEqual(DispatchPatchModel.of().patchDispatch(root, "nope", {note: "x"}), false);
  assert.strictEqual(DispatchPatchModel.of().patchDispatch(root, "D-a", {retry_verdict: "retry"}), true);

  const row = DispatchReadsModel.of().readDispatches(root)[0];
  assert.strictEqual(row.retry_verdict, "retry");
  assert.strictEqual(row.action, "做 D-a", "通用补丁不得丢弃其他字段");
});
