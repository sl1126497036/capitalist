/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchTreeRules} = require("../dist/model/rules/DispatchTreeRules.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {RebuildTreeRules} = require("../dist/model/rules/RebuildTreeRules.js");
const {TreeRebuildService} = require("../dist/service/loop/TreeRebuildService.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-rebuild-"));
  RootInitModel.of().createTaskRoot({target: "存量重建树", policySpec: "minimal", root: base});
  return base;
}

function put(root, id, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date().toISOString(),
    stage: "U1",
    shard: id,
    action: `做 ${id}`,
    status: "open",
    lineage: id,
    ...extra,
  });
}

function rowsById(root) {
  return new Map(DispatchReadsModel.of().readDispatches(root).map((d) => [String(d.id), d]));
}

test("同一件事的三条失败记录：归并成一条待办，另两条取消，父节点继承到代表派单", () => {
  const root = sandbox();
  const failedAt = new Date(Date.now() - 60_000).toISOString();

  put(root, "P", {action: "做上游的活"});
  for (const id of ["C1", "C2", "C3"]) {
    put(root, id, {
      action: "做下游的活",
      status: "failed",
      done_at: failedAt,
      parent: "P",
      parent_reason: "要上游的产物",
    });
  }

  const plan = RebuildTreeRules.of().planRebuild(root);
  const group = plan.clusters.find((g) => g.members.includes("C3"));
  assert.ok(group, "三条记录归成一组");
  assert.deepStrictEqual([...group.members].sort(), ["C1", "C2", "C3"]);
  assert.strictEqual(group.representative, "C3", "全组未完工时取记录中的最后一条作为代表");

  TreeRebuildService.of().applyRebuild(root, plan);
  const rows = rowsById(root);

  const groupRows = ["C1", "C2", "C3"].map((id) => rows.get(id));
  assert.deepStrictEqual(
    groupRows.map((r) => r.status),
    ["canceled", "canceled", "open"],
    "同一件事只留一条待办：两个 canceled、一个 open",
  );

  assert.strictEqual(rows.get("C3").parent, "P", "父节点继承到代表派单");
  assert.match(String(rows.get("C3").parent_reason), /重建/, "父边注明由重建产生");
  assert.match(String(rows.get("C1").note), /并入代表单 C3/, "被取消的残留应写明并入的对象");
  assert.strictEqual(plan.stats.trees, 1, "下游挂在代表派单上，两条记录合成同一棵树的两个节点");

  /* 幂等：再读一次台账应当无事可做，否则第二轮会再次关闭刚重开的待办。 */
  const again = RebuildTreeRules.of().planRebuild(root);
  assert.strictEqual(again.stats.cancel + again.stats.reopen, 0, "重建成果不会被第二次重建推翻");
});

test("组内有 done：整组不进树，失败的残留被取消，代表为空", () => {
  const root = sandbox();
  const doneAt = new Date(Date.now() - 120_000).toISOString();

  put(root, "D1", {action: "做同一件事", status: "failed", done_at: doneAt});
  put(root, "D2", {action: "做同一件事", status: "done", done_at: doneAt});
  put(root, "D3", {action: "做同一件事", status: "failed", done_at: doneAt});

  const plan = RebuildTreeRules.of().planRebuild(root);
  const group = plan.clusters.find((g) => g.members.includes("D2"));
  assert.ok(group);
  assert.strictEqual(group.settledBy, "D2", "取组内已完工的派单作为代表");
  assert.strictEqual(group.representative, "", "已完工的组不参与重建，代表为空");
  assert.strictEqual(plan.stats.trees, 0, "整组不进树，重建后没有未完工的根");

  TreeRebuildService.of().applyRebuild(root, plan);
  const rows = rowsById(root);

  assert.strictEqual(rows.get("D2").status, "done", "完工记录不动");
  assert.strictEqual(rows.get("D1").status, "canceled", "失败的残留被取消");
  assert.strictEqual(rows.get("D3").status, "canceled");
  assert.match(String(rows.get("D1").note), /同一件事已完成于 D2/, "取消原因指向已完工的派单");

  const live = DispatchReadsModel.of().readDispatches(root).filter((d) => ["open", "claimed", "review"].includes(String(d.status)));
  assert.deepStrictEqual(live, [], "重建后没有待办");
});

test("子派单关联已完工的父派单：重建不连这条边，按根处理并记入注意事项", () => {
  const root = sandbox();
  put(root, "P", {action: "做上游的活", status: "done", done_at: new Date(Date.now() - 60_000).toISOString()});
  put(root, "C", {action: "做下游的活", parent: "P", parent_reason: "要上游的产物"});

  const plan = RebuildTreeRules.of().planRebuild(root);
  const item = plan.items.find((x) => x.id === "C");
  assert.strictEqual(item.parent, "", "父组已完成，边不重建");
  assert.strictEqual(plan.stats.trees, 1, "子派单自身即为一棵树的根");
  assert.ok(
    plan.warnings.some((w) => w.includes("C") && w.includes("P")),
    `注意事项应写明这条边被放弃：${plan.warnings.join(" / ")}`,
  );

  TreeRebuildService.of().applyRebuild(root, plan);
  const rows = rowsById(root);

  assert.strictEqual(rows.get("C").status, "open", "子派单留在待办里");
  assert.strictEqual(rows.get("C").parent, "", "已完工的父派单不进树，旧父边一并清除");
  assert.strictEqual(rows.get("P").status, "done", "完工记录不动");

  const forest = DispatchTreeRules.of().dispatchForest(DispatchReadsModel.of().readDispatches(root));
  assert.ok(forest.roots.includes("C"), "重建后子派单是可调度的根");
});

test("已上报待裁决的派单，重建不应把待裁决派单打回 open", () => {
  const root = sandbox();
  put(root, "D-report", {status: "reported", reported_at: new Date().toISOString()});
  put(root, "D-review", {status: "review"});
  put(root, "D-open");

  const plan = RebuildTreeRules.of().planRebuild(root);
  TreeRebuildService.of().applyRebuild(root, plan);

  const rows = rowsById(root);
  assert.equal(rows.get("D-report").status, "reported", "reported 必须保留");
  assert.ok(rows.get("D-report").reported_at, "报告时间不应清除");
  assert.equal(rows.get("D-review").status, "review", "review 必须保留");
});

test("已上报待裁决的派单，重建不应把待裁决派单打回 open", () => {
  const root = sandbox();
  put(root, "D-report", {status: "reported", reported_at: new Date().toISOString()});
  put(root, "D-review", {status: "review"});
  put(root, "D-open");

  const plan = RebuildTreeRules.of().planRebuild(root);
  TreeRebuildService.of().applyRebuild(root, plan);

  const rows = rowsById(root);
  assert.equal(rows.get("D-report").status, "reported", "reported 必须保留");
  assert.ok(rows.get("D-report").reported_at, "报告时间不应清除");
  assert.equal(rows.get("D-review").status, "review", "review 必须保留");
});

test("用户手动取消的派单，重建不应把已取消派单再次排回队列", () => {
  const root = sandbox();
  put(root, "D-user-closed", {
    status: "canceled",
    by: "user",
    done_at: new Date().toISOString(),
    rebuilt_at: "2026-11-03T03:26:55.249Z",
  });

  const plan = RebuildTreeRules.of().planRebuild(root);
  TreeRebuildService.of().applyRebuild(root, plan);

  assert.equal(rowsById(root).get("D-user-closed").status, "canceled", "用户取消的派单不应复活");
});

test("带 rebuilt_at 记号的用户取消派单，重建同样保持取消", () => {
  const root = sandbox();
  put(root, "D-user-closed", {
    status: "canceled",
    by: "user",
    done_at: new Date().toISOString(),
    rebuilt_at: "2026-11-03T03:26:55.249Z",
  });

  const plan = RebuildTreeRules.of().planRebuild(root);
  TreeRebuildService.of().applyRebuild(root, plan);

  assert.equal(rowsById(root).get("D-user-closed").status, "canceled", "用户取消的派单不应复活");
});

test("重建不跨组归并：分属两个组的同 workKey 记录各成一条", () => {
  /*
   * 跨组合并的后果是静默的：并成一条后只有一个代表留在台账里，另一个组少一名成员。
   * 组的完成条件是“全体完成”，少算一名就可能提前放行下游。
   */
  const root = sandbox();
  put(root, "A1", {action: "做同一件事", status: "failed", group: "G1"});
  put(root, "A2", {action: "做同一件事", status: "failed", group: "G1"});
  put(root, "B1", {action: "做同一件事", status: "failed", group: "G2"});

  const plan = RebuildTreeRules.of().planRebuild(root);
  const withA = plan.clusters.find((g) => g.members.includes("A1"));
  const withB = plan.clusters.find((g) => g.members.includes("B1"));
  assert.ok(withA && withB);
  assert.notStrictEqual(withA, withB, "不同组不得并成一条");
  assert.deepStrictEqual([...withA.members].sort(), ["A1", "A2"]);
  assert.deepStrictEqual([...withB.members], ["B1"]);
});

test("重建跨组归并：组号大小写与前导零不影响判定", () => {
  const root = sandbox();
  put(root, "A1", {action: "做同一件事", status: "failed", group: "G01"});
  put(root, "A2", {action: "做同一件事", status: "failed", group: "g1"});
  const plan = RebuildTreeRules.of().planRebuild(root);
  const g = plan.clusters.find((x) => x.members.includes("A1"));
  assert.deepStrictEqual([...g.members].sort(), ["A1", "A2"], "#G01 与 G1 归为同一组后可以合并");
});
