/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 看板命令的返回形态：成功只有业务体，失败只有 `{ code, message }`。
 *
 * 覆盖命令结果的返回约定：`runCommand` 不返回 `status`，状态码映射只在 `board/http.ts`；
 * 同时钉住 `confirm-dispatch` 已使用同一出口，路由不再自行读取台账。
 */

const test = require("node:test");
const {CommandRouterService} = require("../dist/service/board/command/CommandRouterService.js");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-cmd-"));
  RootInitModel.of().createTaskRoot({target: "命令返回形态", policySpec: "minimal", root: base});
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

test("成功分支：返回业务体，不含 status / error 字段", () => {
  const root = sandbox();
  put(root, "D-a");
  put(root, "D-b");
  const body = CommandRouterService.of().runCommand(root, {action: "promote", id: "D-b"});
  assert.strictEqual(body.ok, true);
  assert.strictEqual(body.status, undefined, "状态码不属于业务体");
  assert.strictEqual(body.error, undefined);
});

test("失败分支：抛出四类异常，携带 code，不自行选择状态码", () => {
  const root = sandbox();
  assert.throws(
    () => CommandRouterService.of().runCommand(root, {action: "promote", id: "nope"}),
    (e) => e.code === "target_missing" && e.status === undefined,
    "找不到目标应是 target_missing，且不能带 HTTP 状态码",
  );
  assert.throws(
    () => CommandRouterService.of().runCommand(root, {action: "nope"}),
    (e) => e.code === "bad_request",
  );
});

test("路由不再自行写入派单状态：command.ts 不引用写入口", () => {
  const route = readFileSync(resolve(__dirname, "../src/api/board/routes/CommandApi.ts"), "utf8");
  assert.ok(!/core\/dispatch\/state/.test(route), "路由不应直接引写入口");
  assert.ok(!/finishDispatch|settle\s*\(/.test(route), "确认结束的写入应留在 Service");
});

test("看板命令不再直接改派单行：commands.ts 不调用通用补丁与状态写函数", () => {
  const cmd = readFileSync(resolve(__dirname, "../src/service/board/command/CommandRouterService.ts"), "utf8");
  for (const name of ["patchDispatch", "appendDispatch", "finishDispatch", "holdDispatch", "openReviewDispatch"]) {
    assert.ok(!new RegExp(`\\b${name}\\s*\\(`).test(cmd), `看板命令不应直接调用 ${name}，改经 core/dispatch/state 的命名意图`);
  }
  assert.ok(!/writeJsonl\(\s*dispatchPath/.test(cmd), "看板命令不应整表写派单记录");
});
