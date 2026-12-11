/**
 * 线程命名 lib/chatNames.js：派单匹配顺序、未知状态分档与任务名的回落链。
 */

const test = require("node:test");
const assert = require("node:assert");

const {lib, close} = require("./web-lib.cjs");

let names;
test.before(async () => {
  names = await lib("/src/lib/chatNames.js");
});
test.after(close);

const dispatches = [
  {id: "D-1", shard: "P1", action: "把对话面板拆成三份组件"},
  {id: "D-2", shard: "P2", action: "补齐投影单测"},
];

test("① dispatchOf 先按 id 再按同分片回落", () => {
  assert.equal(names.dispatchOf({dispatch: "D-1", shard: "P2"}, dispatches).id, "D-1");
  assert.equal(names.dispatchOf({shard: "P2"}, dispatches).id, "D-2");
  assert.equal(names.dispatchOf({dispatch: "D-9", shard: "P9"}, dispatches), null);
  assert.equal(names.dispatchOf(null, dispatches), null);
});

test("② bucketOf 未知状态归 bad（与后端 taskBucket 一致）", () => {
  assert.equal(names.bucketOf({bucket: "run"}), "run");
  /* 前端不按 status 推导：字段缺失即异常档，让问题可见。 */
  assert.equal(names.bucketOf({status: "running"}), "bad");
  assert.equal(names.bucketOf(null), "bad");
});

test("③ nameOf 在缺 title 时使用分片映射作为回退", () => {
  assert.equal(names.nameOf({title: "改标题"}, dispatches), "改标题");
  const byShard = names.nameOf({shard: "P1"}, dispatches);
  assert.ok(byShard.length > 0);
  assert.notEqual(byShard, "P1");
  /* 既无 title 也无分片时取派单正文摘要。 */
  const byAction = names.nameOf({dispatch: "D-2"}, dispatches);
  assert.ok(byAction.length > 0);
});
