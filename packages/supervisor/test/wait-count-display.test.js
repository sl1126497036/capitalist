/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 一张单同时等待多个具名前置时，界面要拿到“还剩几项”的总数。
 *
 * 只给第一个未完成编号时，编号会随前置逐个完成向前跳动（#24 -> #25），
 * 看起来像等待目标被反复修改。`stuck_wait_count` 与首个卡点同源下发，
 * 队列行与任务森林据此显示“等待 #N 等 M 项”。
 *
 * 单前置、组前置与 `"*"` 屏障不在此列：它们各有更合适的既有文案。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {ThreadPageService} = require("../dist/service/board/thread/ThreadPageService.js");
const {ForestBuilder} = require("../dist/service/board/view/ForestBuilder.js");
const {ThreadNoService} = require("../dist/service/usage/ThreadNoService.js");
const {DependencyRules} = require("../dist/model/rules/DependencyRules.js");
const {DirectiveRefRules} = require("../dist/model/rules/DirectiveRefRules.js");

/**
 * `total` 个前置 + 一张等待全部前置的下游单；前 `done` 个已完成，其余执行中。
 * 编号按写入顺序分配，下游任务号为 `total + 1`。
 */
function scene({total = 4, done = 0} = {}) {
  const root = mkdtempSync(join(tmpdir(), "capitalist-wait-count-"));
  RootInitModel.of().createTaskRoot({target: "多前置等待计数", policySpec: "minimal", root});
  const at = new Date(Date.now() - 120_000).toISOString();
  for (let i = 1; i <= total; i += 1) {
    const settled = i <= done;
    const id = `${i}-1`;
    DispatchWriteModel.of().appendDispatch(root, {
      id,
      lineage: id,
      stage: "S0",
      shard: "",
      at,
      action: `前置 ${i}`,
      status: settled ? "done" : "claimed",
      ...(settled ? {done_at: at} : {}),
    });
  }
  const nextId = `${total + 1}-1`;
  DispatchWriteModel.of().appendDispatch(root, {
    id: nextId,
    lineage: nextId,
    stage: "S0",
    shard: "",
    at: new Date().toISOString(),
    action: "汇总下游",
    status: "open",
    after: Array.from({length: total}, (_, k) => `${k + 1}-1`),
  });
  return {root, nextId};
}

function nextThread(root, nextId) {
  const page = ThreadPageService.of().buildThreadsPage(root, 50);
  return page.threads.find((t) => t.dispatch === nextId);
}

test("多个前置均未完成时给出剩余总数与首个卡点", () => {
  const {root, nextId} = scene({total: 4});
  const t = nextThread(root, nextId);
  assert.ok(t, "下游派单要出现在线程列表里");
  assert.equal(t.stuck_on, "1-1", "卡点记录 id 是声明序最靠前的未完成前置");
  assert.equal(t.stuck_on_no, "01", "同时给出可读任务编号");
  assert.equal(t.stuck_wait_count, 4, "四个前置都未完成，计数为 4（含首个）");
});

test("前置逐个完成后计数递减、首个编号前移，但仍是同一批等待", () => {
  const {root, nextId} = scene({total: 4, done: 2});
  const t = nextThread(root, nextId);
  assert.equal(t.stuck_on, "3-1", "前两个完成后，卡点前移到第三个前置");
  assert.equal(t.stuck_on_no, "03");
  assert.equal(t.stuck_wait_count, 2, "只剩两个未完成前置");
});

test("只有一个前置时不下发计数，界面沿用“等待 #N”", () => {
  const {root, nextId} = scene({total: 1});
  const t = nextThread(root, nextId);
  assert.equal(t.stuck_on_no, "01");
  assert.equal(t.stuck_wait_count, undefined, "单项等待不需要“等 N 项”的概括");
});

test("任务森林节点下发同一份计数", () => {
  const {root, nextId} = scene({total: 4});
  ThreadNoService.of().assignThreadNos(root, [DirectiveRefRules.of().laneKeyOf({shard: ""})]);
  const nos = ThreadNoService.of().dispatchNoTable(root);
  const view = ForestBuilder.of().build(root, (id) => nos.get(id) ?? "");
  const node = view.trees.flatMap((tree) => tree.nodes).find((n) => n.id === nextId);
  assert.ok(node, "下游派单要出现在森林里");
  assert.equal(node.state, "waiting");
  assert.equal(node.stuckOnNo, nos.get("1-1"));
  assert.equal(node.stuckWaitCount, 4);
});

test("组前置与纯屏障不按散列派单计数", () => {
  const rules = DependencyRules.of();
  const claimed = [{id: "1-1", status: "claimed"}, {id: "2-1", status: "claimed"}];

  // 无组索引时组号原样保留且排在派单前；首个卡点是组，走“整组 + 成员”文案。
  const groupWaiting = {id: "9-1", parent: "G2", after: ["G2", "1-1", "2-1"]};
  assert.equal(rules.waitCountOf(groupWaiting, claimed), 0);

  // 纯 "*" 屏障没有具名前置，屏障规模由 barrierOf 单独统计。
  const barrierWaiting = {id: "9-1", after: ["*"]};
  assert.equal(rules.waitCountOf(barrierWaiting, claimed), 0);
});
