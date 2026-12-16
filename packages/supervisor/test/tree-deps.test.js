/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/** 前置判定：派单前置沿用原规则，组前置整组完成才放行。 */

const test = require("node:test");
const assert = require("node:assert");

const {PrerequisitesRules} = require("../dist/model/rules/PrerequisitesRules.js");
const {GroupsModel} = require("../dist/model/record/GroupsModel.js");
const {DependencyRules} = require("../dist/model/rules/DependencyRules.js");

function d(id, status, extra = {}) {
  return {id, at: "2026-11-20T00:00:00.000Z", stage: "S0", action: `做 ${id}`, status, lineage: id, ...extra};
}

function g(id) {
  return {id, title: `组 ${id}`, at: "2026-11-20T00:00:00.000Z", state: "open"};
}

test("没有前置：可直接执行", () => {
  const rows = [d("1-1", "open")];
  assert.deepStrictEqual(DependencyRules.of().pendingOf(rows[0], rows), []);
  assert.strictEqual(DependencyRules.of().isReady(rows[0], rows), true);
  assert.strictEqual(DependencyRules.of().firstBlocker(rows[0], rows), "");
});

test("派生链身份：lineage 为空串时回退到派单 id", () => {
  const rules = PrerequisitesRules.of();
  assert.strictEqual(rules.lineageOf({id: "D-1", lineage: ""}), "D-1");
  assert.strictEqual(rules.lineageOf({id: "D-2", lineage: "D-1"}), "D-1");
});

test("派单前置未完成：与原有判定一致", () => {
  const rows = [d("1-1", "claimed"), d("2-1", "open", {parent: "1-1"})];
  assert.deepStrictEqual(DependencyRules.of().pendingOf(rows[1], rows), PrerequisitesRules.of().pendingPrerequisites(rows[1], rows));
  assert.strictEqual(DependencyRules.of().isReady(rows[1], rows), false);
});

test("派单前置已完成：可执行", () => {
  const rows = [d("1-1", "done"), d("2-1", "open", {parent: "1-1"})];
  assert.deepStrictEqual(DependencyRules.of().pendingOf(rows[1], rows), []);
});

test("组前置：成员未全部完成则不放行，返回组号而非成员号", () => {
  const rows = [
    d("1-1", "done", {group: "G1"}),
    d("2-1", "claimed", {group: "G1"}),
    d("3-1", "open", {parent: "G1"}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [g("G1")]);
  assert.deepStrictEqual(DependencyRules.of().pendingOf(rows[2], rows, idx), ["G1"]);
  assert.strictEqual(DependencyRules.of().isReady(rows[2], rows, idx), false);
});

test("组前置：整组完成即放行", () => {
  const rows = [
    d("1-1", "done", {group: "G1"}),
    d("2-1", "done", {group: "G1"}),
    d("3-1", "open", {parent: "G1"}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [g("G1")]);
  assert.deepStrictEqual(DependencyRules.of().pendingOf(rows[2], rows, idx), []);
  assert.strictEqual(DependencyRules.of().isReady(rows[2], rows, idx), true);
});

test("组前置：组断链同样不放行，且给出的是组号", () => {
  const rows = [
    d("1-1", "done", {group: "G1"}),
    d("2-1", "failed", {group: "G1", retry_verdict: "give_up"}),
    d("3-1", "open", {parent: "G1"}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [g("G1")]);
  assert.deepStrictEqual(DependencyRules.of().pendingOf(rows[2], rows, idx), ["G1"]);
});

test("同时挂组与组外派单：两类都查，顺序为组在前、派单在后", () => {
  const rows = [
    d("1-1", "claimed"),
    d("2-1", "claimed", {group: "G1"}),
    d("3-1", "open", {parent: "G1", after: ["1-1"]}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [g("G1")]);
  const pending = DependencyRules.of().pendingOf(rows[2], rows, idx);
  assert.strictEqual(pending[0], "G1");
  assert.strictEqual(pending[1], "1-1");
});

test("组边覆盖组内成员边：同一批前置只计一次", () => {
  const rows = [
    d("1-1", "claimed", {group: "G1"}),
    d("2-1", "open", {group: "G1"}),
    d("3-1", "open", {parent: "G1", after: ["1-1", "2-1"]}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [g("G1")]);
  assert.deepStrictEqual(DependencyRules.of().pendingOf(rows[2], rows, idx), ["G1"]);
  assert.strictEqual(DependencyRules.of().isReady(rows[2], rows, idx), false);
});

test("取消组后按已收尾放行：残留的成员边不再阻塞", () => {
  const rows = [
    d("1-1", "open", {group: "G1"}),
    d("2-1", "open", {parent: "G1", after: ["1-1"]}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [{...g("G1"), state: "canceled"}]);
  assert.deepStrictEqual(DependencyRules.of().pendingOf(rows[1], rows, idx), []);
  assert.strictEqual(DependencyRules.of().isReady(rows[1], rows, idx), true);
});

test("组前置已完成、派单前置未完成：仍不放行", () => {
  const rows = [
    d("1-1", "claimed"),
    d("2-1", "done", {group: "G1"}),
    d("3-1", "open", {parent: "G1", after: ["1-1"]}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [g("G1")]);
  assert.deepStrictEqual(DependencyRules.of().pendingOf(rows[2], rows, idx), ["1-1"]);
});

test("屏障 * 保留：仍有其他派单在执行则继续等待", () => {
  const rows = [d("1-1", "open"), d("9-9", "open", {after: ["*"]})];
  assert.deepStrictEqual(DependencyRules.of().pendingOf(rows[1], rows), ["*"]);
  assert.strictEqual(DependencyRules.of().firstBlocker(rows[1], rows), "", "屏障不是具体卡点");
});

test("缺少组索引时不静默放行：组号留在未满足清单里", () => {
  const rows = [d("1-1", "done", {group: "G1"}), d("3-1", "open", {parent: "G1"})];
  assert.deepStrictEqual(DependencyRules.of().pendingOf(rows[1], rows), ["G1"]);
  assert.strictEqual(DependencyRules.of().isReady(rows[1], rows), false);
});

test("splitPrerequisites：拆出派单与组，保留屏障标记", () => {
  const split = DependencyRules.of().splitPrerequisites({parent: "G2", after: ["1-1", "G1", "*"]});
  assert.deepStrictEqual(split.dispatchIds, ["1-1"]);
  /* 顺序即声明顺序：`parent` 在前，`after` 按写入顺序。 */
  assert.deepStrictEqual(split.groupIds, ["G2", "G1"]);
  assert.strictEqual(split.barrier, true);
});

test("组的成员全部是 canceled：按已完成放行", () => {
  const rows = [d("1-1", "canceled", {group: "G1"}), d("3-1", "open", {parent: "G1"})];
  const idx = GroupsModel.of().groupIndexOf(rows, [g("G1")]);
  assert.deepStrictEqual(DependencyRules.of().pendingOf(rows[1], rows, idx), []);
});

test("屏障规模：分运行与排队，终态不计，目标派单不计入其中", () => {
  const rows = [
    d("1-1", "claimed"),
    d("2-1", "open"),
    d("3-1", "done"),
    d("4-1", "failed"),
    d("9-1", "open", {after: ["*"]}),
  ];
  assert.deepStrictEqual(PrerequisitesRules.of().barrierOf(rows[4], rows), {
    barrier: true,
    alive: 2,
    running: 1,
    queued: 1,
  });
  assert.deepStrictEqual(PrerequisitesRules.of().barrierOf(rows[0], rows), {
    barrier: false,
    alive: 0,
    running: 0,
    queued: 0,
  });
});

test("立即执行越过屏障：只跳过 *，具名前置照旧", () => {
  const rows = [d("1-1", "done"), d("2-1", "open"), d("9-1", "open", {after: ["*"]})];
  assert.strictEqual(DependencyRules.of().isReady(rows[2], rows), false, "默认仍要等其余任务到终态");
  assert.strictEqual(
    DependencyRules.of().isReady(rows[2], rows, undefined, {skipBarrier: true}),
    true,
    "确认立即执行后越过屏障",
  );

  const named = [d("1-1", "open"), d("2-1", "open"), d("9-1", "open", {after: ["1-1", "*"]})];
  assert.strictEqual(
    DependencyRules.of().isReady(named[2], named, undefined, {skipBarrier: true}),
    false,
    "具名前置没完成，插队也不放行",
  );
});
