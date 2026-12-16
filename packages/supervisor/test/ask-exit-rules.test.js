const test = require("node:test");
const assert = require("node:assert");

const {canHibernateAfterAskExit} = require("../dist/domain/ask/AskExitRules.js");

const base = {
  exitCode: 0,
  workerActive: true,
  stopReason: "",
  recordedAskId: "Q1",
  currentAskId: "Q1",
  awaitingUser: true,
};

test("只有提问后正常结束的活动进程才进入答复等待", () => {
  assert.equal(canHibernateAfterAskExit(base), true);
});

test("非零退出和信号终止仍走原失败回收", () => {
  assert.equal(canHibernateAfterAskExit({...base, exitCode: 1}), false);
  assert.equal(canHibernateAfterAskExit({...base, exitCode: null}), false);
});

test("已被监工判停、让位或记录停止原因的进程不接管", () => {
  assert.equal(canHibernateAfterAskExit({...base, workerActive: false}), false);
  assert.equal(canHibernateAfterAskExit({...base, stopReason: "stuck"}), false);
});

test("旧提问或无提问的退出不挂到当前答复", () => {
  assert.equal(canHibernateAfterAskExit({...base, recordedAskId: "Q0"}), false);
  assert.equal(canHibernateAfterAskExit({...base, currentAskId: ""}), false);
});

test("监工仍在线受理的问题不按人工等待挂起", () => {
  assert.equal(canHibernateAfterAskExit({...base, awaitingUser: false}), false);
});
