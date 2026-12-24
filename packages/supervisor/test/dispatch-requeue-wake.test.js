/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 唤醒已结束的单：一次写盘即 `status=open` 且 `wake_at` 非空。
 *
 * 覆盖重派唤醒的用例 U5 与 C1+C2：较早看板分两次 `capitalist update`（先 status、后 wake_at），
 * 两次子进程之间同一张单已是 `open` 而 `wake_at` 为空，监工每轮补暂停标记会在这段
 * 中间态上将该派单重新标回暂停。现在合并为一次 requeue。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {CmdQuoteService} = require("../dist/service/board/command/CmdQuoteService.js");
const {REOPEN_GRANT} = require("../dist/domain/dispatch/ReopenRules.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-requeue-"));
  RootInitModel.of().createTaskRoot({target: "唤醒测试", policySpec: "minimal", root: base});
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

test("requeue：状态与唤醒时刻同一次写清，并清理终止字段", () => {
  const root = sandbox();
  put(root, "D-done", {status: "done", done_at: "2026-11-01T00:00:00.000Z", closed_by: "user"});

  const r = DispatchWriteModel.of().requeueDispatch(root, "D-done", REOPEN_GRANT.user, "用户重新派发");
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.dispatch.status, "open");
  assert.ok(r.dispatch.wake_at, "wake_at 必须同时落盘，否则中间态会被补暂停标记");

  const row = DispatchReadsModel.of().readDispatches(root)[0];
  assert.strictEqual(row.status, "open");
  assert.ok(row.wake_at);
  assert.strictEqual(row.done_at, undefined, "done_at 保留会阻断重派");
  assert.strictEqual(row.closed_by, undefined);
});

test("requeue：已在排队的派单不重排、不覆盖 wake_at", () => {
  const root = sandbox();
  put(root, "D-open", {status: "open"});
  const r = DispatchWriteModel.of().requeueDispatch(root, "D-open", REOPEN_GRANT.user, "重复唤醒");
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(DispatchReadsModel.of().readDispatches(root)[0].wake_at, undefined, "排队中的派单不应凭空多出唤醒时刻");
});

test("看板 say 唤醒：已结束的派单一调即回到 open，不留中间态", () => {
  const root = sandbox();
  put(root, "D-1", {status: "done", worker: "W-1", done_at: "2026-11-01T00:00:00.000Z"});

  const r = CmdQuoteService.of().reopenDispatch(root, "W-1");
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.id, "D-1");

  const row = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === "D-1");
  assert.strictEqual(row.status, "open");
  assert.ok(row.wake_at, "唤醒时刻必须与状态一起落盘");
});
