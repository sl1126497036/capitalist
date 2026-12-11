/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 确认结束经 `runCommand`：路由只收发，结束判定与写入在 Service。
 *
 * 覆盖确认链路的语义（U6、B5）：重复确认必须返回 conflict，不能静默成功。
 */

const test = require("node:test");
const {CommandRouterService} = require("../dist/service/board/command/CommandRouterService.js");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-confirm-"));
  RootInitModel.of().createTaskRoot({target: "确认结束", policySpec: "minimal", root: base});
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

test("确认结束：待确认的派单结为 done，答复只给出 id", () => {
  const root = sandbox();
  put(root, "D-r", {status: "review", review_note: "改完了"});

  const body = CommandRouterService.of().runCommand(root, {action: "confirm-dispatch", id: "D-r"});
  assert.strictEqual(body.ok, true);
  assert.strictEqual(body.id, "D-r");
  assert.strictEqual(DispatchReadsModel.of().readDispatches(root)[0].status, "done");
  assert.strictEqual(DispatchReadsModel.of().readDispatches(root)[0].note, "改完了", "结束说明沿用待确认时的备注");
});

test("重复确认：第二次返回 conflict，不动已完成的状态", () => {
  const root = sandbox();
  put(root, "D-r", {status: "review"});
  CommandRouterService.of().runCommand(root, {action: "confirm-dispatch", id: "D-r"});

  assert.throws(
    () => CommandRouterService.of().runCommand(root, {action: "confirm-dispatch", id: "D-r"}),
    (e) => e.code === "conflict",
  );
  assert.strictEqual(DispatchReadsModel.of().readDispatches(root)[0].status, "done");
});

test("缺 id 与找不到派单：分别是 bad_request 与 target_missing", () => {
  const root = sandbox();
  assert.throws(
    () => CommandRouterService.of().runCommand(root, {action: "confirm-dispatch"}),
    (e) => e.code === "bad_request",
  );
  assert.throws(
    () => CommandRouterService.of().runCommand(root, {action: "confirm-dispatch", id: "nope"}),
    (e) => e.code === "target_missing",
  );
});
