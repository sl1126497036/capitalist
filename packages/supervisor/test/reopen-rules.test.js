/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 重开规则。
 *
 * 两条规则必须分开：
 * 1. 用户要求重开：任何状态都能重开，包括进行中的、已完成的、用户结束后又改变主意的。
 * 2. 监工自行判定重派：仅针对失败的派单；用户手动结束的派单不得被自动拉回队列。
 *
 * 此处覆盖第 1 条与编号定位；第 2 条由 loop 的救援分支保证（仅放行 failed）。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {ThreadNoService} = require("../dist/service/usage/ThreadNoService.js");
const {REOPEN_GRANT} = require("../dist/domain/dispatch/ReopenRules.js");
const {ReopenDispatchService} = require("../dist/service/ReopenDispatchService.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const LINEAGE = "D-abc123";

/** 一个任务根：一张指定状态的派单，并在编号表中为其分配 #1。 */
function scenario(status, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "capitalist-reopen-"));
  RootInitModel.of().createTaskRoot({target: "重开规则", policySpec: "minimal", root});
  DispatchWriteModel.of().appendDispatch(root, {
    id: LINEAGE,
    at: new Date(Date.now() - 60_000).toISOString(),
    shard: "",
    action: "同一件事",
    status,
    lineage: LINEAGE,
    ...extra,
  });
  /* 线程键 = x + lineage 尾 6 位，与 laneKeyOf 的派生一致。 */
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  writeFileSync(
    join(root, ".capitalist", "ledger", "thread-no.json"),
    JSON.stringify({next: 2, ids: {"xabc123": 1}}),
  );
  return root;
}

test("用户要求重开：已结束的派单按编号能定位到", () => {
  for (const st of ["done", "closed", "failed"]) {
    const root = scenario(st);
    const hit = ThreadNoService.of().dispatchOfThreadNo(root, 1, DispatchReadsModel.of().readDispatches(root), {includeDone: true});
    assert.ok(hit, `${st} 的派单必须能被用户按编号找到`);
    assert.strictEqual(hit.id, LINEAGE);
  }
});

test("用户要求重开：用户手动结束（closed）也能恢复至队列", () => {
  const root = scenario("closed");
  const next = DispatchWriteModel.of().requeueDispatch(root, LINEAGE, REOPEN_GRANT.user, "用户要求重开");
  assert.ok(next.ok, "closed 必须能重开");
  assert.strictEqual(next.dispatch.status, "open");
});

test("用户要求重开：进行中的派单亦可恢复至队列", () => {
  /* 进行中由调用方先停止进程，这里只验证状态可恢复。 */
  const root = scenario("claimed");
  const next = DispatchWriteModel.of().requeueDispatch(root, LINEAGE, REOPEN_GRANT.user, "用户要求重开");
  assert.ok(next.ok);
  assert.strictEqual(next.dispatch.status, "open");
});

test("仅看进行中派单时，已结束的派单不会被误认为当前目标", () => {
  const root = scenario("closed");
  assert.strictEqual(
    ThreadNoService.of().dispatchOfThreadNo(root, 1, DispatchReadsModel.of().readDispatches(root)),
    undefined,
    "默认判定用于表示“该派单的执行进度”，不能把已结束的派单计入",
  );
});

// 授权闸：用户阻断态的派单只能由用户重开，监工的自动路径一律拒绝并留痕。

function refusalsOf(root) {
  return JsonFileUtils.of()
    .readJsonl(LedgerModel.of().eventsPath(root))
    .filter((e) => String(e.event) === "reopen_refused");
}

test("监工自动路径不得重开用户取消的派单", () => {
  const root = scenario("canceled", {by: "user"});
  const r = ReopenDispatchService.of().reopenSettledDispatch(root, LINEAGE, "裁决打回后重做", REOPEN_GRANT.supervisor);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "user_canceled");
  const refs = refusalsOf(root);
  assert.strictEqual(refs.length, 1, "拒绝要留痕，事后能查到是谁想把它拉起来");
  assert.strictEqual(refs[0].grant, "supervisor");
  assert.strictEqual(
    DispatchReadsModel.of().readDispatches(root).length, 1, "没有开出第二张派单",
  );
});

test("监工自动路径不得重开用户单条暂停的派单", () => {
  const root = scenario("open", {paused_at: "2026-12-12T14:41:37.294Z", paused_by: "user", paused_scope: "dispatch"});
  const r = ReopenDispatchService.of().reopenSettledDispatch(root, LINEAGE, "上报超时退回", REOPEN_GRANT.supervisor);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "user_paused");
  assert.strictEqual(refusalsOf(root)[0].reason, "user_paused");
});

test("监工自动路径不得把用户暂停的派单放回队列", () => {
  const root = scenario("open", {paused_at: "2026-12-12T14:41:37.294Z", paused_by: "user", paused_scope: "dispatch"});
  const r = DispatchWriteModel.of().requeueDispatch(root, LINEAGE, REOPEN_GRANT.supervisor, "换模型重启");
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "user_paused");
});

test("用户要求重开：放行用户取消的派单，并开出新的一张", () => {
  const root = scenario("canceled", {by: "user"});
  const r = ReopenDispatchService.of().reopenSettledDispatch(root, LINEAGE, "用户要求重跑", REOPEN_GRANT.user);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.dispatch.status, "open");
  assert.notStrictEqual(r.dispatch.id, LINEAGE);
  assert.strictEqual(refusalsOf(root).length, 0, "用户本人的重开不算拒绝");
});

test("用户要求重开：用户暂停的派单也可放回队列", () => {
  const root = scenario("open", {paused_at: "2026-12-12T14:41:37.294Z", paused_by: "user", paused_scope: "dispatch"});
  const r = DispatchWriteModel.of().requeueDispatch(root, LINEAGE, REOPEN_GRANT.user, "用户点了继续");
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.dispatch.status, "open");
});
