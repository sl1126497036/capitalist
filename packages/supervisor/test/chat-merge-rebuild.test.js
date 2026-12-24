/** 前端消息缓冲：全量取数按服务端投影重建，去掉已合并的旧消息。 */

const test = require("node:test");
const assert = require("node:assert");
const {resolve} = require("node:path");
const {pathToFileURL} = require("node:url");

const PKG = resolve(__dirname, "..");

test("全量取数以服务端为准：服务端合并掉的消息不残留在缓冲里", async () => {
  const {rebuildMessages} = await import(pathToFileURL(resolve(PKG, "web/src/lib/chatMerge.js")).href);
  const stale = {
    id: "3-S2U-1798103549097",
    at: "2026-12-24T09:13:02.464Z",
    role: "supervisor",
    kind: "say",
    text: "未达标的差距须如实记录。",
  };
  const directive = {
    id: "3-S2W-1798103583927",
    at: "2026-12-24T09:13:05.000Z",
    role: "supervisor",
    kind: "say",
    action: "amend",
    text: "已转告工作进程：当前水墨版……",
  };
  const merged = {...directive, text: `${directive.text}\n未达标的差距须如实记录。`};
  const out = rebuildMessages([stale, directive], [merged], false);
  assert.equal(out.length, 1, "只保留服务端合并后的追加气泡");
  assert.equal(out[0].id, directive.id);
  assert.ok(out[0].text.endsWith("未达标的差距须如实记录。"));
});

test("全量响应截断时保留窗口起点之前的历史，窗口内仍以服务端为准", async () => {
  const {rebuildMessages} = await import(pathToFileURL(resolve(PKG, "web/src/lib/chatMerge.js")).href);
  const old = {id: "m-old", at: "2026-12-24T08:00:00.000Z", role: "user", kind: "say", text: "更早的记录"};
  const stale = {id: "m-stale", at: "2026-12-24T09:10:00.000Z", role: "supervisor", kind: "say", text: "应被去重"};
  const first = {id: "m-1", at: "2026-12-24T09:00:00.000Z", role: "user", kind: "say", text: "一"};
  const second = {id: "m-2", at: "2026-12-24T09:05:00.000Z", role: "supervisor", kind: "say", text: "二"};
  const out = rebuildMessages([old, stale, first], [first, second], true);
  assert.deepEqual(out.map((m) => m.id), [old.id, first.id, second.id]);
});

test("增量取数仍按编号合并，不删除既有消息", async () => {
  const {mergeMessages} = await import(pathToFileURL(resolve(PKG, "web/src/lib/chatMerge.js")).href);
  const a = {id: "m-1", at: "2026-12-24T09:00:00.000Z", role: "user", kind: "say", text: "一"};
  const b = {id: "m-2", at: "2026-12-24T09:05:00.000Z", role: "supervisor", kind: "say", text: "二"};
  const out = mergeMessages([a], [b]);
  assert.deepEqual(out.map((m) => m.id), [a.id, b.id]);
});
