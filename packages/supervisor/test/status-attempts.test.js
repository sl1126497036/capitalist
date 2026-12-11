/**
 * 派单历史行 lib/status.js:attemptRows：会话面板“派单”弹层读它。
 *
 * 词与配色只能来自同一张结束码表；最后一次没有结局时按行上的状态出词，
 * 不能在组件里另拼一套。
 */

const test = require("node:test");
const assert = require("node:assert");

const {lib, close} = require("./web-lib.cjs");

let status;
test.before(async () => {
  status = await lib("/src/lib/status.js");
});
test.after(close);

test("三次派发：编号补零、各取对应结局，当前这一次无结局时按行状态出词", () => {
  const rows = status.attemptRows({
    status: "queued",
    dispatch: "3-3",
    attempts: [
      {no: "3-1", end: "failed", reason: "登录状态无效", by: "supervisor"},
      {no: "3-2", end: "canceled", by: "user"},
      {no: "3-3"},
    ],
  });
  assert.deepStrictEqual(
    rows.map((r) => [r.no, r.word, r.tone, r.note, r.last]),
    [
      ["#03-1", "异常", "bad", "登录状态无效", false],
      ["#03-2", "已取消", "cancel", "用户", false],
      ["#03-3", "排队", "idle", "", true],
    ],
  );
  assert.strictEqual(rows[2].key, "3-3-2", "key 用派单号加序号，重派同名时不冲突");
});

test("当前这一次已有结局：按结束码出词，不取行上的进程状态", () => {
  const rows = status.attemptRows({
    status: "exited",
    attempts: [{no: "21-1", end: "canceled", by: "supervisor"}],
  });
  assert.strictEqual(rows[0].word, "已取消");
  assert.strictEqual(rows[0].tone, "cancel");
  assert.strictEqual(rows[0].note, "监工");
});

test("没有派单历史时返回空数组，不抛错", () => {
  assert.deepStrictEqual(status.attemptRows({status: "orphan"}), []);
  assert.deepStrictEqual(status.attemptRows(null), []);
});
