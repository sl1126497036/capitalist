/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {ForestBuilder} = require("../dist/service/board/view/ForestBuilder.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-forest-view-"));
  RootInitModel.of().createTaskRoot({target: "工作树看板", policySpec: "minimal", root: base});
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
    lineage: id,
    ...extra,
  });
}

/** 直接改台账行：模拟进程退出后判定失败、手工修改结构等外部事实。 */
function patch(root, id, fields) {
  const rows = DispatchReadsModel.of().readDispatches(root).map((x) => (x.id === id ? {...x, ...fields} : x));
  JsonFileUtils.of().writeJsonl(DispatchReadsModel.of().dispatchPath(root), rows);
}

function nodeOf(view, id) {
  for (const t of view.trees) for (const n of t.nodes) if (n.id === id) return n;
  return null;
}

test("空森林：记录没有派单时返回空树集，不报错", () => {
  const root = sandbox();
  const v = ForestBuilder.of().build(root);
  assert.strictEqual(v.empty, true);
  assert.deepStrictEqual(v.trees, []);
  assert.strictEqual(v.totals.total, 0);
  assert.strictEqual(v.degraded, "");
  assert.deepStrictEqual(v.anomalies.cycles, []);
});

test("单节点树：一个根、零子节点，进度数值为 1/1", () => {
  const root = sandbox();
  put(root, "S1", {title: "独立的一单"});
  const v = ForestBuilder.of().build(root);

  assert.strictEqual(v.empty, false);
  assert.strictEqual(v.trees.length, 1);
  const t = v.trees[0];
  assert.strictEqual(t.rootId, "S1");
  assert.strictEqual(t.maxDepth, 0);
  assert.strictEqual(t.stats.total, 1);
  assert.strictEqual(t.alive, true, "排队中的派单计为存活");

  const n = t.nodes[0];
  assert.strictEqual(n.title, "独立的一单");
  assert.strictEqual(n.state, "queued");
  assert.strictEqual(n.childCount, 0);
  assert.strictEqual(n.parent, "");
  assert.strictEqual(n.blocked, false);
});

test("深度大于 3 的链：父在子前、层数正确，未满足前置则标记为等待父节点", () => {
  const root = sandbox();
  put(root, "L0");
  put(root, "L1", {parent: "L0", parent_reason: "等 L0"});
  put(root, "L2", {parent: "L1", parent_reason: "等 L1"});
  put(root, "L3", {parent: "L2", parent_reason: "等 L2"});
  put(root, "L4", {parent: "L3", parent_reason: "等 L3"});

  const v = ForestBuilder.of().build(root);
  assert.strictEqual(v.trees.length, 1);
  const t = v.trees[0];
  assert.strictEqual(t.stats.total, 5);
  assert.strictEqual(t.maxDepth, 4);
  assert.deepStrictEqual(
    t.nodes.map((n) => n.id),
    ["L0", "L1", "L2", "L3", "L4"],
    "先序：父一定排在子前面",
  );
  assert.deepStrictEqual(
    t.nodes.map((n) => n.depth),
    [0, 1, 2, 3, 4],
  );

  assert.strictEqual(nodeOf(v, "L0").state, "queued", "根节点没有前置，处于排队状态");
  for (const id of ["L1", "L2", "L3", "L4"]) {
    const n = nodeOf(v, id);
    assert.strictEqual(n.state, "waiting", `${id} 的前置没完成`);
    assert.ok(n.stuckOn, `${id} 须标出卡在哪个节点`);
  }
  assert.strictEqual(nodeOf(v, "L1").stuckOn, "L0");
});

test("成环：不陷入死循环，环节点收入降级树并给出提示", () => {
  const root = sandbox();
  put(root, "C1", {parent: "C2", parent_reason: "环"});
  put(root, "C2", {parent: "C1", parent_reason: "环"});

  const v = ForestBuilder.of().build(root);
  assert.strictEqual(v.anomalies.cycles.length, 1, "识别出一组环");
  assert.deepStrictEqual([...v.anomalies.cycles[0]].sort(), ["C1", "C2"]);
  assert.ok(v.degraded.includes("成环"), "降级提示须说明所见内容");

  const cyclic = v.trees.filter((t) => t.cycle);
  assert.strictEqual(cyclic.length, 1, "环上的节点单独成树，不为环上节点虚构根节点");
  assert.strictEqual(cyclic[0].stats.total, 2);
  assert.strictEqual(cyclic[0].alive, false, "环节点等不到根节点，不计为存活");
  assert.ok(cyclic[0].nodes.every((n) => n.inCycle), "环上节点都要标 inCycle");
  assert.ok(cyclic[0].nodes.every((n) => n.blocked), "环上节点按断链处理：环上链路无法继续");
});

test("成环 + 环下子树：下游节点一并纳入，渲染层不会陷入死循环", () => {
  const root = sandbox();
  put(root, "C1", {parent: "C2", parent_reason: "环"});
  put(root, "C2", {parent: "C1", parent_reason: "环"});
  put(root, "C3", {parent: "C2", parent_reason: "挂在环下面"});

  const v = ForestBuilder.of().build(root);
  const cyclic = v.trees.find((t) => t.cycle);
  assert.ok(cyclic);
  assert.deepStrictEqual(cyclic.nodes.map((n) => n.id).sort(), ["C1", "C2", "C3"]);
  assert.strictEqual(nodeOf(v, "C3").blocked, true);
});

test("阻塞：父节点失败后整棵子树标记断链，并指回失败的派单", () => {
  const root = sandbox();
  put(root, "P0");
  put(root, "P1", {parent: "P0", parent_reason: "等 P0"});
  put(root, "P2", {parent: "P1", parent_reason: "等 P1"});
  put(root, "Q0", {parent: "P0", parent_reason: "等 P0"});
  patch(root, "P0", {status: "failed", note: "worker exited", retry_why: "测试挂死 600 秒"});

  const v = ForestBuilder.of().build(root);
  const t = v.trees.find((x) => x.nodes.some((n) => n.id === "P0"));
  assert.ok(t);
  assert.strictEqual(t.stats.blocked, 4, "失败节点自身也计为断链");
  assert.strictEqual(t.alive, false, "整棵树断链后不计为存活");

  const p0 = nodeOf(v, "P0");
  assert.strictEqual(p0.state, "failed");
  assert.strictEqual(p0.blockedBy, "P0");
  assert.ok(p0.reason.includes("测试挂死"), "失败原因取自记录");

  for (const id of ["P1", "P2", "Q0"]) {
    const n = nodeOf(v, id);
    assert.strictEqual(n.blocked, true, `${id} 在断链子树里`);
    assert.strictEqual(n.blockedBy, "P0", `${id} 须指回断链的派单`);
  }
});

test("失败后重派：同一父节点下的其他子节点按各自父节点判定，互不牵连", () => {
  const root = sandbox();
  put(root, "A1");
  put(root, "A1b", {lineage: "A1", attempt: 2});
  patch(root, "A1", {status: "failed", retry_why: "第一次失败"});

  const v = ForestBuilder.of().build(root);
  assert.strictEqual(v.trees.length, 1, "同一 lineage 的重派归并为一条，旧尝试不单独成树");
  const retried = nodeOf(v, "A1b");
  assert.strictEqual(retried.retries, 1, "重派次数取 attempt-1");
  assert.strictEqual(retried.blocked, false, "新派单不受旧派单失败牵连");
});

test("运行中的子树节点：父节点失败不改写子节点状态，仅将未启动的后代标为断链", () => {
  const root = sandbox();
  put(root, "R0");
  put(root, "R1", {parent: "R0", parent_reason: "等 R0"});
  put(root, "R2", {parent: "R1", parent_reason: "等 R1"});
  patch(root, "R0", {status: "failed", retry_why: "挂了"});
  patch(root, "R1", {status: "claimed", worker: "W-1"});

  const v = ForestBuilder.of().build(root);
  const r1 = nodeOf(v, "R1");
  assert.strictEqual(r1.state, "running");
  assert.strictEqual(r1.blocked, false, "运行中的派单不算断链");
  assert.strictEqual(nodeOf(v, "R2").blocked, true, "其下游尚未启动的节点仍计为断链");
  assert.strictEqual(nodeOf(v, "R2").blockedBy, "R0", "断链的来源是最上面那张失败的父派单");
  assert.strictEqual(v.trees[0].alive, true, "有进程运行中，这棵树计为存活");
});

test("排序：仍有存活节点的树排在前面，已全部结束的树排在后面", () => {
  const root = sandbox();
  put(root, "D1");
  put(root, "D2");
  patch(root, "D1", {status: "done", note: "完成"});

  const v = ForestBuilder.of().build(root);
  assert.deepStrictEqual(
    v.trees.map((t) => t.rootId),
    ["D2", "D1"],
    "仍有排队节点的树排在前面，已完成的排在后面",
  );
  assert.strictEqual(v.trees[1].alive, false);
  assert.strictEqual(v.trees[1].stats.remaining, 0);
});

test("排序：同层节点先按状态分档，再按任务号从小到大", () => {
  const root = sandbox();
  put(root, "K1");
  put(root, "K2", {parent: "K1", parent_reason: "等 K1"});
  put(root, "K3", {parent: "K1", parent_reason: "等 K1"});
  put(root, "K4", {parent: "K1", parent_reason: "等 K1"});
  patch(root, "K1", {status: "claimed"});
  patch(root, "K3", {status: "done", note: "完成"});

  /* K2、K4 在等前置，算排队档；K3 已完成，排在同层末尾。 */
  const nos = new Map([["K2", "03"], ["K3", "05"], ["K4", "09"]]);
  const v = ForestBuilder.of().build(root, (id) => nos.get(id) ?? "");
  const level1 = v.trees[0].nodes.filter((n) => n.depth === 1).map((n) => n.id);
  assert.deepStrictEqual(level1, ["K2", "K4", "K3"], "排队档按号小的在前，已完成的排最后");
});

test("排序：多棵树按根节点分档，同档按根的任务号从小到大", () => {
  const root = sandbox();
  put(root, "F1");
  put(root, "F2");
  patch(root, "F1", {status: "done", note: "完成"});
  patch(root, "F2", {status: "done", note: "完成"});

  const nos = new Map([["F1", "04"], ["F2", "11"]]);
  const v = ForestBuilder.of().build(root, (id) => nos.get(id) ?? "");
  assert.deepStrictEqual(v.trees.map((t) => t.rootId), ["F1", "F2"], "同为已完成时号小的树排在前面");
});

test("总计：跨树的节点数与状态计数加起来等于记录行数", () => {
  const root = sandbox();
  put(root, "E1");
  put(root, "E2", {parent: "E1", parent_reason: "等 E1"});
  put(root, "E3");
  patch(root, "E1", {status: "claimed"});

  const v = ForestBuilder.of().build(root);
  assert.strictEqual(v.totals.total, 3);
  assert.strictEqual(v.totals.running, 1);
  assert.strictEqual(v.totals.waiting, 1);
  assert.strictEqual(v.totals.queued, 1);
  assert.strictEqual(v.totals.remaining, 3);
  const sum = v.trees.reduce((n, t) => n + t.stats.total, 0);
  assert.strictEqual(sum, 3, "每棵树仅包含自身节点");
});

test("等其余全部结束的屏障派单：树上标等待，并给出剩余任务数", () => {
  const root = sandbox();
  put(root, "A");
  put(root, "B");
  put(root, "Z", {after: ["*"]});
  const v = ForestBuilder.of().build(root);
  const z = nodeOf(v, "Z");
  assert.strictEqual(z.state, "waiting", "被屏障拦住时不得显示为排队中");
  assert.strictEqual(z.stuckOn, "", "屏障不是具名卡点");
  assert.deepStrictEqual(z.waitBarrier, {alive: 2, running: 0, queued: 2});
  assert.strictEqual(nodeOf(v, "A").waitBarrier, undefined, "普通排队派单不带屏障计数");
});
