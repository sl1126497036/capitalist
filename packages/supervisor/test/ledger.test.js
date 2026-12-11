/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/** 台账与状态写入的回归测试。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {ViolationLedgerModel} = require("../dist/model/record/ViolationLedgerModel.js");
const {ReviewLedgerModel} = require("../dist/model/record/ReviewLedgerModel.js");
const {SessionLedgerModel} = require("../dist/model/record/SessionLedgerModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");

function tmpRoot(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ledger-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  writeFileSync(
    join(root, ".capitalist", "runtime", "state.json"),
    JSON.stringify({
      version: 2,
      target: "t",
      contract: "minimal",
      policy_path: "x",
      stage: "S0",
      next_action: "",
      rev: 0,
      ...extra,
    }),
  );
  return root;
}

const hit = (root, evidence, session = "s1") =>
  ViolationLedgerModel.of().recordViolation(root, {
    rule: "LOCAL-DELETE",
    label: "删除越界",
    evidence,
    decision: "BLOCK",
    session,
  });

test("同一命令 60 秒内只记一次（保证“第几次”计数有效）", () => {
  const root = tmpRoot();
  const a = hit(root, "rm -rf /tmp/x");
  const b = hit(root, "rm -rf /tmp/x");
  const c = hit(root, "rm -rf /tmp/x");

  assert.equal(a.recorded, true);
  assert.equal(a.nth, 1);
  assert.equal(b.recorded, false, "重复内容不记账");
  assert.equal(b.nth, 1);
  assert.equal(c.nth, 1);
  assert.equal(ViolationLedgerModel.of().openViolations(root, "s1").length, 1);
});

test("内容不同则累加：nth 递增到 3，level 同步升到 3", () => {
  const root = tmpRoot();
  assert.equal(hit(root, "rm -rf /tmp/a").nth, 1);
  assert.equal(hit(root, "rm -rf /tmp/b").nth, 2);
  const third = hit(root, "rm -rf /tmp/c");
  assert.equal(third.nth, 3);
  assert.equal(third.level, 3);
});

test("会话隔离：其他会话的记录不计入本会话", () => {
  const root = tmpRoot();
  hit(root, "rm -rf /tmp/a", "s1");
  hit(root, "rm -rf /tmp/b", "s2");
  assert.equal(ViolationLedgerModel.of().openViolations(root, "s1").length, 1);
  assert.equal(ViolationLedgerModel.of().openViolations(root, "s2").length, 1);

  const n = ViolationLedgerModel.of().resolveViolations(root, {session: "s1"});
  assert.equal(n, 1);
  assert.equal(ViolationLedgerModel.of().openViolations(root, "s1").length, 0);
  assert.equal(ViolationLedgerModel.of().openViolations(root, "s2").length, 1, "不得误清其他会话");
});

test("消解之后同类再犯算新的一次", () => {
  const root = tmpRoot();
  hit(root, "rm -rf /tmp/a");
  hit(root, "rm -rf /tmp/b");
  assert.equal(ViolationLedgerModel.of().openViolations(root, "s1")[0].nth, 2);

  ViolationLedgerModel.of().resolveViolations(root, {session: "s1"});
  assert.equal(ViolationLedgerModel.of().openViolations(root, "s1").length, 0);

  // 已消解的记录不参与去重，也不计入次数
  const again = hit(root, "rm -rf /tmp/c");
  assert.equal(again.nth, 3, "累计次数继续递增（历史不过期）");
  assert.equal(ViolationLedgerModel.of().openViolations(root, "s1")[0].nth, 3);
});

test("复核队列：同一证据不重复排队，消解后可再排", () => {
  const root = tmpRoot();
  const first = ReviewLedgerModel.of().recordReview(root, {
    rule: "LOCAL-OUTSIDE",
    label: "越界放行",
    why: "已登记理由",
    evidence: "cat C:/outside/x",
    session: "s1",
  });
  const dup = ReviewLedgerModel.of().recordReview(root, {
    rule: "LOCAL-OUTSIDE",
    label: "越界放行",
    why: "已登记理由",
    evidence: "cat C:/outside/x",
    session: "s1",
  });
  assert.equal(first, true);
  assert.equal(dup, false);
  assert.equal(ReviewLedgerModel.of().openReviews(root).length, 1);

  assert.equal(ReviewLedgerModel.of().resolveReviews(root, "0"), 1);
  assert.equal(ReviewLedgerModel.of().openReviews(root).length, 0);

  const again = ReviewLedgerModel.of().recordReview(root, {
    rule: "LOCAL-OUTSIDE",
    label: "越界放行",
    evidence: "cat C:/outside/x",
    session: "s1",
  });
  assert.equal(again, true, "消解之后同一条动作可以重新排队");
});

test("会话登记与退役", () => {
  const root = tmpRoot();
  SessionLedgerModel.of().touchSession(root, "s1");
  SessionLedgerModel.of().touchSession(root, "s1", {compact: true});
  SessionLedgerModel.of().touchSession(root, "s2");

  const all = SessionLedgerModel.of().loadSessions(root);
  assert.equal(Object.keys(all).length, 2);
  assert.equal(all.s1.compacts, 1);
  assert.equal(all.s1.retired, false);

  assert.equal(SessionLedgerModel.of().retireSession(root, "s1", "交接"), true);
  assert.equal(SessionLedgerModel.of().loadSessions(root).s1.retired, true);
  assert.equal(SessionLedgerModel.of().retireSession(root, "nope"), false, "未登记过的会话不应视为退役成功");
});

test("updateState：成功写会把 rev 加一", () => {
  const root = tmpRoot();
  const before = TaskStateModel.of().load(root).rev;
  TaskStateModel.of().update(root, (s) => {
    s.next_action = "新的一步";
  });
  const after = TaskStateModel.of().load(root);
  assert.equal(after.rev, before + 1);
  assert.equal(after.next_action, "新的一步");
});

test("updateState：任务根不存在时返回 null，不抛", () => {
  const root = join(tmpdir(), "definitely-no-capitalist-root-xyz");
  assert.equal(TaskStateModel.of().update(root, (s) => {
    s.stage = "S9";
  }), null);
});
