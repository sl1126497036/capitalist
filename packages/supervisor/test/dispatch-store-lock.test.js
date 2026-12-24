/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 派单记录存储原语：锁内重读、一次写盘。
 *
 * 覆盖写锁的语义（U1）：“两个 mutateRow 并发改不同派单，两行都保留改动；mutateRows 期间读到的是
 * 旧快照不会被写回”：用“先读取旧快照、再由另一个写者插入新行”复现同一种覆盖条件。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DispatchModel} = require("../dist/model/record/DispatchModel.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-store-"));
  RootInitModel.of().createTaskRoot({target: "存储原语测试", policySpec: "minimal", root: base});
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

test("两次单行改动都保留：后写者不会用旧快照覆盖先写者", () => {
  const root = sandbox();
  put(root, "D-a");
  put(root, "D-b");

  /* 调用方手里的快照：若两次改动之间不重新读盘，第二次写入将用旧快照覆盖第一次写入的整份数组。 */
  const stale = DispatchModel.of().readRows(root);
  assert.strictEqual(stale.length, 2);

  const first = DispatchModel.of().mutateRow(root, "D-a", (cur) => ({...cur, note: "A 改过"}));
  assert.strictEqual(first.ok, true);

  const second = DispatchModel.of().mutateRow(root, "D-b", (cur) => ({...cur, note: "B 改过"}));
  assert.strictEqual(second.ok, true);

  const rows = DispatchReadsModel.of().readDispatches(root);
  assert.strictEqual(rows.find((d) => d.id === "D-a").note, "A 改过", "先写的改动被后写覆盖了");
  assert.strictEqual(rows.find((d) => d.id === "D-b").note, "B 改过");
});

test("批量改动读取的是锁内新快照：期间插入的新行不会被覆盖", () => {
  const root = sandbox();
  put(root, "D-a");

  /* 旧快照只有一张；批量改动开始前另一个写者插入了一张新派单。 */
  const stale = DispatchModel.of().readRows(root);
  assert.strictEqual(stale.length, 1);
  put(root, "D-new");

  const r = DispatchModel.of().mutateRows(root, (rows) => rows.map((d) => ({...d, note: "批量"})));
  assert.strictEqual(r.ok, true);

  const ids = DispatchReadsModel.of().readDispatches(root).map((d) => d.id);
  assert.deepStrictEqual(ids, ["D-a", "D-new"], "新插入的行被旧快照写回了");
  assert.ok(DispatchReadsModel.of().readDispatches(root).every((d) => d.note === "批量"), "批量改动要覆盖锁内看到的全部行");
});

test("返回 null 表示不改：记录保持原样且不报错", () => {
  const root = sandbox();
  put(root, "D-a");
  const before = DispatchReadsModel.of().readDispatches(root)[0];

  const r = DispatchModel.of().mutateRow(root, "D-a", () => null);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.value.changed, false);
  assert.deepStrictEqual(DispatchReadsModel.of().readDispatches(root)[0], before);
});

test("appendRow 追加一行，不改已有行", () => {
  const root = sandbox();
  put(root, "D-a");
  const r = DispatchModel.of().appendRow(root, {
    id: "D-b",
    at: new Date().toISOString(),
    stage: "S0",
    shard: "b",
    action: "做 D-b",
    status: "open",
  });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(DispatchReadsModel.of().readDispatches(root).map((d) => d.id), ["D-a", "D-b"]);
});
