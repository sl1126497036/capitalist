/**
 * 会话行上的派单历史：重派之后，前面几次的结局要能在面板上查到。
 *
 * 行上的 `end` 只说得清最近一次；派过几次、上几次怎么结束的，原先只留在监工的聊天记录里。
 * 界面靠这份历史回答“该派单派给谁了、现在到哪一步”，不在前端拼编号或猜结局。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, rmSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {ThreadsService} = require("../dist/service/board/thread/ThreadsService.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-attempts-"));
  for (const d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) {
    mkdirSync(join(root, ".capitalist", d), {recursive: true});
  }
  RootInitModel.of().createTaskRoot({target: "派单历史", policySpec: "minimal", root, supervisor: false});
  return root;
}

/** 一个任务派过三次（失败放弃重派、用户取消、重开在排队），另一个任务只派过一次。 */
function seed(root) {
  // 取消单在列表里只保留 24 小时，时间戳必须相对当前时间，写死日期会让用例随日期腐坏。
  const at = new Date(Date.now() - 60_000).toISOString();
  // 派生链：同一任务的重派单都记首个派单 id，第一单自身也记该 id。
  const base = {at, stage: "S0", action: "做事", attempt: 1, shard: "", title: "同一件事", lineage: "3-1"};
  DispatchWriteModel.of().appendDispatch(root, {
    id: "3-1", ...base, status: "failed", done_at: at,
    retry_verdict: "give_up", retry_why: "登录状态无效", by: "supervisor", note: "登录状态无效",
  });
  DispatchWriteModel.of().appendDispatch(root, {
    id: "3-2", ...base, status: "canceled", done_at: at, by: "user", note: "用户取消",
  });
  DispatchWriteModel.of().appendDispatch(root, {id: "3-3", ...base, status: "open"});
  DispatchWriteModel.of().appendDispatch(root, {
    id: "4-1", ...base,
    lineage: "4-1",
    title: "另一件事",
    shard: "s4",
    status: "canceled",
    done_at: at,
    by: "supervisor",
    note: "监工作废",
  });
}

test("派单历史按派发序列出每次的结局", () => {
  const root = sandbox();
  try {
    seed(root);
    const row = ThreadsService.of().buildThreads(root).find((t) => String(t.dispatch) === "3-3");
    assert.ok(row, "重开后的派单应成行");
    assert.deepStrictEqual(row.attempts, [
      {no: "3-1", end: "failed", reason: "登录状态无效", by: "supervisor"},
      {no: "3-2", end: "canceled", by: "user"},
      {no: "3-3"},
    ]);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("只派过一次的派单也带一条历史：编号与取消的操作人都要能显示", () => {
  const root = sandbox();
  try {
    seed(root);
    const row = ThreadsService.of().buildThreads(root).find((t) => String(t.dispatch) === "4-1");
    assert.ok(row, "已取消的派单应成行");
    assert.deepStrictEqual(row.attempts, [{no: "4-1", end: "canceled", by: "supervisor"}]);
    assert.strictEqual(row.end, "canceled", "历史上最后一次的结局与行上的结束码同源");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
