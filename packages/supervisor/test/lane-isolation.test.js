/**
 * 会话隔离：一个任务一条会话。
 *
 * 判据：同一任务的派单（`7-1`、`7-2`）续接同一条会话；不同任务互不可见；
 * 无任务号的派单按派单号单独成会话，不按分片与其他派单合并。
 */

const test = require("node:test");
const assert = require("node:assert");
const {existsSync, mkdirSync, mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {SessionLaneService} = require("../dist/service/judge/SessionLaneService.js");

function emptyRoot() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-lane-iso-"));
  mkdirSync(join(root, ".capitalist", "sessions"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "workers"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "runtime"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "ledger"), {recursive: true});
  return root;
}

function laneFile(root, base) {
  return join(root, ".capitalist", "sessions", `${base}.json`);
}

test("同一任务的重派续接同一条会话：7-1 与 7-2 均使用 capitalist-7", () => {
  const root = emptyRoot();
  const first = SessionLaneService.of().pickLane(root, {id: "7-1", shard: "s1", action: "做第一段"});
  const second = SessionLaneService.of().pickLane(root, {id: "7-2", shard: "s2", action: "做第二段"});

  assert.strictEqual(first.resume, false, "首次无可续接的会话");
  assert.strictEqual(second.id, first.id, "同一任务的重派须续接同一条会话");
  assert.strictEqual(second.resume, true);
  assert.ok(existsSync(laneFile(root, "capitalist-7")), "会话按任务号生成一份记录");
});

test("不同任务不共用会话：7 与 8 的会话 id 不同，互不续接", () => {
  const root = emptyRoot();
  const a = SessionLaneService.of().pickLane(root, {id: "7-1", shard: "same", action: "甲"});
  const b = SessionLaneService.of().pickLane(root, {id: "8-1", shard: "same", action: "乙"});

  assert.notStrictEqual(a.id, b.id, "同分片也不得合并为一条会话");
  assert.strictEqual(b.resume, false, "另一个任务无可续接的上下文");
});

test("无任务号的派单按派单号单独成会话，不按分片合并", () => {
  const root = emptyRoot();
  const a = SessionLaneService.of().pickLane(root, {id: "D-alpha", shard: "x", action: "甲"});
  const b = SessionLaneService.of().pickLane(root, {id: "D-beta", shard: "x", action: "乙"});

  assert.notStrictEqual(a.id, b.id);
  assert.strictEqual(b.resume, false, "无任务号不做任务内续接");
  assert.ok(existsSync(laneFile(root, "capitalist-alpha")));
  assert.ok(existsSync(laneFile(root, "capitalist-beta")));
});
