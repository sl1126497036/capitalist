/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 树视图的重派合并。
 *
 * 重派出来的是新派单，与原单不共 `lineage`，只在 `supersedes` 上指着原单。
 * 组判定（`GroupGraphRules`）两种关系都认，树若只认 lineage，同一件事会在树里
 * 多出几张失败单压着下游，读数随之增加。这里锁住四处口径：
 * 一个事项只成一个节点、旧单不进读数、来源与原因写在接替单上、组徽标按事项计。
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {GroupsModel} = require("../dist/model/record/GroupsModel.js");
const {ForestBuilder} = require("../dist/service/board/view/ForestBuilder.js");

function sandbox(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `cap-forest-supersede-${prefix}-`));
  fs.mkdirSync(path.join(root, ".capitalist", "inbox"), {recursive: true});
  return root;
}

/** 建一张单；`lineage` 默认等于 id，`supersedes` 显式给才写。 */
function put(root, id, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date().toISOString(),
    stage: "S0",
    shard: id,
    action: `做 ${id}`,
    status: "open",
    lineage: id,
    ...extra,
  });
}

function nodesOf(view) {
  return view.trees.flatMap((t) => t.nodes);
}

function nodeOf(view, id) {
  return nodesOf(view).find((n) => n.id === id) ?? null;
}

test("重派的派单接替失败派单：树里只留接替后的派单，来源与原因写在接替后的派单上", () => {
  const root = sandbox("basic");
  put(root, "10-1", {status: "failed", retry_why: "模型额度不可用", note: "余额不足"});
  put(root, "11-1", {status: "done", supersedes: "10-1", at: new Date().toISOString()});

  const v = ForestBuilder.of().build(root);

  assert.strictEqual(nodeOf(v, "10-1"), null, "被接替的单不再单独成节点");
  const node = nodeOf(v, "11-1");
  assert.ok(node, "接替后的派单在树上");
  assert.strictEqual(node.redispatchOf, "10-1");
  assert.strictEqual(node.redispatchReason, "模型额度不可用");
  assert.strictEqual(v.totals.total, 1, "数值按事项计，不按派单计");
  assert.strictEqual(v.totals.failed, 0);
  assert.strictEqual(v.totals.blocked, 0);
});

test("连续重派：来源取最早那单，节点取最新那单", () => {
  const root = sandbox("chain");
  put(root, "10-1", {status: "failed", retry_why: "余额不足"});
  put(root, "11-1", {status: "failed", supersedes: "10-1", retry_why: "宿主拒绝"});
  put(root, "12-1", {status: "done", supersedes: "11-1"});

  const v = ForestBuilder.of().build(root);

  assert.deepStrictEqual(
    nodesOf(v).map((n) => n.id),
    ["12-1"],
    "三次尝试只成一条节点",
  );
  assert.strictEqual(nodeOf(v, "12-1").redispatchOf, "10-1", "来源沿链取到最早的派单");
  assert.strictEqual(nodeOf(v, "12-1").state, "done");
});

test("组徽标按事项计：重派不把组的总数撑大", () => {
  const root = sandbox("group");
  const g = GroupsModel.of().issueGroupNo(root, {title: "并行改造", created_by: "llm"});
  assert.strictEqual(g.ok, true, g.error);
  const gid = g.group.id;

  // 两个事项：A 一次过；B 先失败、重派后通过，两张单都挂同一个组。
  put(root, "A-1", {status: "done", group: gid});
  put(root, "B-1", {status: "failed", group: gid, retry_why: "模型额度不可用"});
  put(root, "B-2", {status: "done", group: gid, supersedes: "B-1"});

  const v = ForestBuilder.of().build(root);
  const groupNode = nodeOf(v, gid);

  assert.ok(groupNode, "组是树上的节点");
  assert.strictEqual(groupNode.groupTotal, 2, "组内两个事项，重派次数不计入");
  assert.strictEqual(groupNode.groupDone, 2);
  assert.strictEqual(groupNode.state, "done", "接替的派单通过后整组了结");
  assert.strictEqual(groupNode.groupBroken, undefined, "旧失败派单不再把组标成断链");
  assert.deepStrictEqual(
    nodesOf(v).filter((n) => n.edge === "member").map((n) => n.id).sort(),
    ["A-1", "B-2"],
    "组成员是事项，不是尝试",
  );
});

test("没有 supersedes 时不合并，数值与原来一致", () => {
  const root = sandbox("plain");
  put(root, "20-1", {status: "done"});
  put(root, "21-1", {status: "running"});

  const v = ForestBuilder.of().build(root);

  assert.strictEqual(v.totals.total, 2);
  assert.strictEqual(nodesOf(v).filter((n) => n.redispatchOf).length, 0, "无重派时不写来源");
});

test("supersedes 指向不存在的派单：按独立派单处理，不报错也不吞掉", () => {
  const root = sandbox("dangling");
  put(root, "30-1", {status: "open", supersedes: "29-1"});

  const v = ForestBuilder.of().build(root);

  const node = nodeOf(v, "30-1");
  assert.ok(node, "找不到被接替的派单，接替后的派单仍要在树上");
  assert.strictEqual(node.redispatchOf, undefined);
  assert.strictEqual(v.totals.total, 1);
});

test("过期派单不再算待答复：同链新尝试与重派接替都算过期", () => {
  const root = sandbox("stale");
  put(root, "2-1", {status: "reported", lineage: "2-1", attempt: 1});
  put(root, "2-2", {status: "done", lineage: "2-1", attempt: 2});
  put(root, "10-1", {status: "reported"});
  put(root, "26-1", {status: "done", supersedes: "10-1"});

  const rows = DispatchReadsModel.of().readDispatches(root);
  const replaced = DispatchReadsModel.of().chainReplacedIds(rows);
  const superseded = DispatchReadsModel.of().supersededIds(rows);

  assert.ok(replaced.has("2-1"), "同链更晚的尝试接续后，旧尝试过期");
  assert.ok(superseded.has("10-1"), "重派接替后，被接替的派单过期");
  const pending = rows.filter(
    (d) => String(d.status ?? "") === "reported" && !replaced.has(String(d.id)) && !superseded.has(String(d.id)),
  );
  assert.deepStrictEqual(pending.map((d) => d.id), [], "两张上报派单都过期，队列里没有待答复");
});
