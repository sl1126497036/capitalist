/** 内部结构测试：任务编号表的等待标记与完整依赖树回查引导。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {CmdContextService} = require("../dist/service/board/command/CmdContextService.js");

function tmpRoot() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-cmdctx-"));
  for (const d of [
    ".capitalist",
    ".capitalist/config",
    ".capitalist/model",
    ".capitalist/ledger",
    ".capitalist/board",
  ]) {
    mkdirSync(join(root, d), {recursive: true});
  }
  return root;
}

test("taskNoLines：行尾渲染具名/组/屏障等待标记，并给 tree 回查引导", () => {
  const root = tmpRoot();
  const threads = [
    {no: "1", status: "running", worker: "w1", title: "甲", shard: "u1", stuck_on_no: "3"},
    {no: "2", status: "queued", worker: "", title: "乙", shard: "", stuck_on: "#G2"},
    {no: "4", status: "queued", worker: "", title: "丁", shard: "", stuck_barrier: {alive: 5, running: 1, queued: 4}},
    {no: "5", status: "running", worker: "w5", title: "戊", shard: ""},
  ];
  const text = CmdContextService.of().taskNoLines(root, threads).join("\n");

  assert.ok(text.includes("等待 #3"), "具名前置应渲染换算后的任务号");
  assert.ok(text.includes("等待 #G2"), "组卡点应直接渲染组标签");
  assert.ok(text.includes("等待屏障（5 个任务未终态）"), "屏障无具名卡点时给未终态计数");
  const wuLine = text.split("\n").find((l) => l.includes("戊"));
  assert.ok(wuLine && wuLine.includes("执行中") && !wuLine.includes("等待"), "无阻塞任务不追加等待标记");
  assert.ok(text.includes("capitalist tree"), "应给出完整父子/前后依赖的回查命令");
});

test("taskNoLines：无任务且无分组时返回空数组，避免给模型空标题", () => {
  assert.deepEqual(CmdContextService.of().taskNoLines(tmpRoot(), []), []);
});
