/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 组内事项聚合与接替：完成数按事项计，补派顶替失败成员不撑大分母。
 *
 * 用真实事故的数据形状做断言：四个成员各重派多次，全失败；补派完成并声明接替。
 * 断言同时看“事项数”与“放行”，避免只修显示、没修判定。
 */

const test = require("node:test");
const assert = require("node:assert");

const {GroupsModel} = require("../dist/model/record/GroupsModel.js");
const {GroupGraphRules} = require("../dist/model/rules/GroupGraphRules.js");

function d(id, status, extra = {}) {
  return {id, at: "2026-11-22T00:00:00.000Z", stage: "S0", action: `做 ${id}`, status, ...extra};
}

function group(id, extra = {}) {
  return {id, title: `组 ${id}`, at: "2026-11-22T00:00:00.000Z", state: "open", ...extra};
}

test("同一件事重派多次：分母按事项计，不随重派次数增长", () => {
  const rows = [
    d("1-1", "failed", {group: "G1", lineage: "1-1", retry_verdict: "hold"}),
    d("1-2", "failed", {group: "G1", lineage: "1-1", retry_verdict: "hold"}),
    d("1-3", "failed", {group: "G1", lineage: "1-1", retry_verdict: "hold"}),
    d("2-1", "done", {group: "G1", lineage: "2-1"}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [group("G1")]);
  const st = GroupGraphRules.of().groupStatusOf("G1", rows, idx);
  assert.strictEqual(st.total, 2, "两个事项，不是四张派单");
  assert.strictEqual(st.done, 1);
  assert.deepStrictEqual(st.pending, ["1-3"], "待完成取事项的代表派单（最新一张）");
  assert.deepStrictEqual(GroupGraphRules.of().groupItemsOf("G1", rows, idx).map((i) => i.ids.length), [3, 1]);
});

test("补派接替失败成员：合并为同一事项，完成后整组放行", () => {
  const rows = [
    d("1-1", "failed", {group: "G1", lineage: "1-1", retry_verdict: "hold"}),
    d("1-2", "failed", {group: "G1", lineage: "1-1", retry_verdict: "hold"}),
    d("2-1", "done", {group: "G1", lineage: "2-1"}),
    d("9-1", "done", {group: "G1", lineage: "9-1", supersedes: "1-1"}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [group("G1")]);
  const st = GroupGraphRules.of().groupStatusOf("G1", rows, idx);
  assert.strictEqual(st.total, 2, "补派顶替，不新增第三项");
  assert.strictEqual(st.done, 2);
  assert.deepStrictEqual(st.pending, []);
  assert.strictEqual(GroupGraphRules.of().groupSettled("G1", rows, idx).settled, true);
  const item = GroupGraphRules.of().groupItemsOf("G1", rows, idx).find((i) => i.key === "1-1");
  assert.deepStrictEqual(item?.ids, ["1-1", "1-2", "9-1"], "接替的派单并入被接替事项");
  assert.strictEqual(item?.head, "9-1", "代表派单取最新一张");
});

test("补派接替但尚未完成：事项仍等待，下游不放行", () => {
  const rows = [
    d("1-1", "failed", {group: "G1", lineage: "1-1", retry_verdict: "hold"}),
    d("2-1", "done", {group: "G1", lineage: "2-1"}),
    d("9-1", "open", {group: "G1", lineage: "9-1", supersedes: "1-1"}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [group("G1")]);
  const st = GroupGraphRules.of().groupStatusOf("G1", rows, idx);
  assert.strictEqual(st.total, 2);
  assert.strictEqual(st.state, "queued");
  assert.deepStrictEqual(st.pending, ["9-1"]);
  assert.strictEqual(GroupGraphRules.of().groupSettled("G1", rows, idx).settled, false);
});

test("接替目标在其他组：不合并，两个组各自计数", () => {
  const rows = [
    d("1-1", "failed", {group: "G1", lineage: "1-1", retry_verdict: "hold"}),
    d("2-1", "done", {group: "G1", lineage: "2-1"}),
    d("9-1", "done", {group: "G2", lineage: "9-1", supersedes: "1-1"}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [group("G1"), group("G2")]);
  assert.strictEqual(GroupGraphRules.of().groupStatusOf("G1", rows, idx).total, 2, "G1 仍两项");
  assert.strictEqual(GroupGraphRules.of().groupStatusOf("G2", rows, idx).total, 1, "G2 只有补派一项");
});

test("接替目标已归档：跳过合并不抛错，按独立事项计", () => {
  const rows = [
    d("1-1", "done", {group: "G1", lineage: "1-1"}),
    d("9-1", "done", {group: "G1", lineage: "9-1", supersedes: "8-1"}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [group("G1")]);
  const st = GroupGraphRules.of().groupStatusOf("G1", rows, idx);
  assert.strictEqual(st.total, 2);
  assert.strictEqual(st.done, 2);
  assert.strictEqual(GroupGraphRules.of().groupSettled("G1", rows, idx).settled, true);
});

test("链式接替：A 被 B 接替、B 被 C 接替，仍算一个事项", () => {
  const rows = [
    d("1-1", "failed", {group: "G1", lineage: "1-1", retry_verdict: "hold"}),
    d("2-1", "failed", {group: "G1", lineage: "2-1", supersedes: "1-1"}),
    d("3-1", "done", {group: "G1", lineage: "3-1", supersedes: "2-1"}),
  ];
  const idx = GroupsModel.of().groupIndexOf(rows, [group("G1")]);
  const st = GroupGraphRules.of().groupStatusOf("G1", rows, idx);
  assert.strictEqual(st.total, 1, "三次接替仍是同一件事");
  assert.strictEqual(st.done, 1);
  assert.strictEqual(GroupGraphRules.of().groupSettled("G1", rows, idx).settled, true);
});
