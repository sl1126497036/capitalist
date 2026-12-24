/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {spawnSync} = require("node:child_process");

const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchTreeRules} = require("../dist/model/rules/DispatchTreeRules.js");
const {PrerequisitesRules} = require("../dist/model/rules/PrerequisitesRules.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const {ParseReplyService} = require("../dist/service/channel/ParseReplyService.js");
const {ThreadNoService} = require("../dist/service/usage/ThreadNoService.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-forest-"));
  RootInitModel.of().createTaskRoot({target: "派单多节点结构", policySpec: "minimal", root: base});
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
  return DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id);
}

/** 直接改记录行（模拟进程退出后判定失败、手工修改结构等外部事实，不改行序）。 */
function patch(root, id, fields) {
  const rows = DispatchReadsModel.of().readDispatches(root).map((x) => (x.id === id ? {...x, ...fields} : x));
  JsonFileUtils.of().writeJsonl(DispatchReadsModel.of().dispatchPath(root), rows);
}

/**
 * 重启后的队列：与 fillSlots 同一条判定（open + 依赖满足），按 compareQueueOrder 排。
 * “重启”= 所有排序输入只从记录文件来，进程内存里什么都不留。
 */
function queueAfterRestart(root) {
  const rows = DispatchReadsModel.of().readDispatches(root);
  return rows
    .map((d, i) => ({d, i}))
    .filter((x) => x.d.status === "open" && PrerequisitesRules.of().dependenciesSettled(x.d, rows))
    .sort((a, b) => DispatchTreeRules.of().compareQueueOrder(a.d, b.d, a.i, b.i))
    .map((x) => x.d.id);
}

test("多节点并行：没有父节点的派单各自成树，互不影响", () => {
  const root = sandbox();
  put(root, "T1");
  put(root, "T1a", {parent: "T1", parent_reason: "要 T1 的产物"});
  put(root, "T2");
  put(root, "T2a", {parent: "T2", parent_reason: "要 T2 的产物"});

  const f = DispatchTreeRules.of().dispatchForest(DispatchReadsModel.of().readDispatches(root));
  assert.deepStrictEqual(f.roots, ["T1", "T2"], "两棵树，各自一个根");
  assert.deepStrictEqual(f.children.T1, ["T1a"]);
  assert.deepStrictEqual(f.children.T2, ["T2a"]);
  assert.strictEqual(f.depth.T1a, 1);
  assert.deepStrictEqual(f.cycles, []);
  assert.deepStrictEqual(f.orphans, []);

  assert.deepStrictEqual(queueAfterRestart(root), ["T1", "T2"], "两棵树的第一层同拍就绪");
  DispatchWriteModel.of().settle(root, "T1", "done", "完成");
  assert.deepStrictEqual(queueAfterRestart(root), ["T1a", "T2"], "T1 完成后其子树继续推进，另一棵不受影响");
});

test("兄弟节点：同挂一个父节点的两张派单在父节点完成后一起就绪", () => {
  const root = sandbox();
  put(root, "A");
  put(root, "B", {parent: "A", parent_reason: "要 A 的接口"});
  put(root, "C", {parent: "A", parent_reason: "要 A 的接口"});

  const f = DispatchTreeRules.of().dispatchForest(DispatchReadsModel.of().readDispatches(root));
  assert.deepStrictEqual(f.children.A, ["B", "C"], "同父即兄弟");

  assert.deepStrictEqual(queueAfterRestart(root), ["A"], "父节点没完成，兄弟都不启动");
  DispatchWriteModel.of().settle(root, "A", "done", "完成");
  assert.deepStrictEqual(queueAfterRestart(root), ["B", "C"], "父完成后兄弟同拍进入队列");
  assert.deepStrictEqual(queueAfterRestart(root), ["B", "C"], "重启后仍是同一组兄弟");
});

test("三层链：A -> B -> C 逐层推进，中间层没完成前最底层不出现", () => {
  const root = sandbox();
  put(root, "A");
  put(root, "B", {parent: "A", parent_reason: "B 要 A 的产物"});
  put(root, "C", {parent: "B", parent_reason: "C 要 B 的产物"});

  assert.deepStrictEqual(queueAfterRestart(root), ["A"]);
  DispatchWriteModel.of().settle(root, "A", "done", "完成");
  assert.deepStrictEqual(queueAfterRestart(root), ["B"]);
  DispatchWriteModel.of().settle(root, "B", "done", "完成");
  assert.deepStrictEqual(queueAfterRestart(root), ["C"]);
});

test("成环：两条互指的树边不会让判定卡死，环上的派单均不启动且被识别", () => {
  const root = sandbox();
  put(root, "A", {parent: "B", parent_reason: "手改出来的环"});
  put(root, "B", {parent: "A", parent_reason: "手改出来的环"});

  const rows = DispatchReadsModel.of().readDispatches(root);
  assert.strictEqual(PrerequisitesRules.of().dependenciesSettled(rows[0], rows), false, "A 等 B，不启动");
  assert.strictEqual(PrerequisitesRules.of().dependenciesSettled(rows[1], rows), false, "B 等 A，不启动");
  assert.deepStrictEqual(queueAfterRestart(root), [], "环上的派单一张都不进队列");

  const f = DispatchTreeRules.of().dispatchForest(rows);
  assert.strictEqual(f.cycles.length, 1, "成环应被识别");
  assert.deepStrictEqual([...f.cycles[0]].sort(), ["A", "B"]);
  assert.strictEqual(f.roots.length, 0, "环上的节点不是任何一棵树的根");
});

test("成环校验：父节点的上溯链已经成环时，新挂上去的派单被拒", () => {
  const root = sandbox();
  put(root, "A", {parent: "B", parent_reason: "手改出来的环"});
  put(root, "B", {parent: "A", parent_reason: "手改出来的环"});
  const rows = DispatchReadsModel.of().readDispatches(root);
  const chk = DispatchTreeRules.of().checkTreeEdge(rows, "A", "要环上的产物");
  assert.strictEqual(chk.ok, false);
  assert.strictEqual(chk.code, "cycle");
  assert.ok(chk.reason.includes("成环"), chk.reason);
});

test("自指树边被拒：父节点不得为当前派单自身", () => {
  const rows = DispatchReadsModel.of().readDispatches(sandbox());
  const chk = DispatchTreeRules.of().checkTreeEdge(rows, "D-self", "理由", "D-self");
  assert.strictEqual(chk.ok, false);
  assert.strictEqual(chk.code, "self_parent");
});

test("孤儿父节点：父记录缺失时放行，并在森林视图中列出（不静默丢弃）", () => {
  const root = sandbox();
  put(root, "A", {parent: "D-gone", parent_reason: "父记录被清理掉了"});
  put(root, "B");
  const rows = DispatchReadsModel.of().readDispatches(root);
  assert.strictEqual(PrerequisitesRules.of().dependenciesSettled(rows[0], rows), true, "等一个不存在的编号没有意义，放行");
  const f = DispatchTreeRules.of().dispatchForest(rows);
  assert.deepStrictEqual(f.orphans, ["A"], "孤儿被列出来，不静默");
  assert.deepStrictEqual(queueAfterRestart(root), ["A", "B"]);
});

async function dispatchViaDirective(root, extra) {
  const w = DirectService.of().appendSupervisorDirective(root, {action: "dispatch", arg: "[t] 新活", ...extra});
  assert.ok(w.ok, `指令应入列：${w.error || ""}`);
  const res = await __testing.applySupervisorDirectives({
    root,
    policy: {},
    state: TaskStateModel.of().load(root),
    wopts: {},
    concurrency: null,
    out: () => {
    },
  });
  assert.ok(res);
  return DirectService.of().listSupervisorDirectives(root).find((x) => x.arg.includes("新活"));
}

test("建派单：PARENT 编号翻译成记录 id，parent_reason 一起保存", async () => {
  const root = sandbox();
  const a = put(root, "1-1");
  /* 新编号体系里派单 id 即编号：`#1` 按任务号前缀解析到 `1-1`。 */

  const rec = await dispatchViaDirective(root, {parent: "#1", parent_reason: "要 A 定稿的接口"});
  assert.strictEqual(rec.result.ok, true, rec.result.reason);
  const created = DispatchReadsModel.of().readDispatches(root).find((x) => x.source === "adhoc" && String(x.action).includes("新活"));
  assert.ok(created, "新派单已建");
  assert.strictEqual(created.parent, a.id, "编号已翻译成记录 id");
  assert.strictEqual(created.parent_reason, "要 A 定稿的接口");
});

test("建单：父节点不存在被拒，原因写明 PARENT，不静默变成无依赖", async () => {
  const root = sandbox();
  const rec = await dispatchViaDirective(root, {parent: "D-nope", parent_reason: "随便挂"});
  assert.strictEqual(rec.result.ok, false, "执行被拒");
  assert.ok(String(rec.result.reason).includes("PARENT"), rec.result.reason);
  assert.ok(
    !DispatchReadsModel.of().readDispatches(root).some((x) => String(x.action).includes("新活")),
    "被拒的派单不进记录",
  );
});

test("建单：父节点已 closed 被拒，父节点不会再有产出，挂上去等于永久等待", async () => {
  const root = sandbox();
  put(root, "A", {status: "closed", done_at: new Date().toISOString()});
  const rec = await dispatchViaDirective(root, {parent: "A", parent_reason: "要 A 的产物"});
  assert.strictEqual(rec.result.ok, false);
  assert.ok(String(rec.result.reason).includes("已关闭"), rec.result.reason);
  assert.ok(
    !DispatchReadsModel.of().readDispatches(root).some((x) => String(x.action).includes("新活")),
    "被拒的派单不进记录",
  );
});

test("建单：写了 PARENT 没写理由被拒，树边要能被判断真假", async () => {
  const root = sandbox();
  put(root, "A");
  const rec = await dispatchViaDirective(root, {parent: "A"});
  assert.strictEqual(rec.result.ok, false);
  assert.ok(String(rec.result.reason).includes("未说明原因"), rec.result.reason);
});

test("建单：PARENT: none 等于不挂父节点（新树 / 兄弟）", async () => {
  const root = sandbox();
  put(root, "A");
  const rec = await dispatchViaDirective(root, {parent: "none"});
  assert.strictEqual(rec.result.ok, true, rec.result.reason);
  const created = DispatchReadsModel.of().readDispatches(root).find((x) => x.source === "adhoc" && String(x.action).includes("新活"));
  assert.ok(created);
  assert.strictEqual(created.parent, undefined, "没有树边");
  assert.strictEqual(PrerequisitesRules.of().dependenciesSettled(created, DispatchReadsModel.of().readDispatches(root)), true);
});

test("挂父节点的派单不参与同类合并：合并会使其承担一条未记录在自身记录上的树边", async () => {
  const root = sandbox();
  put(root, "A");
  const run = async (arg, parent, reason) => {
    const w = DirectService.of().appendSupervisorDirective(root, {
      action: "dispatch",
      arg,
      parent,
      parent_reason: reason
    });
    assert.ok(w.ok, w.error || "");
    await __testing.applySupervisorDirectives({
      root,
      policy: {},
      state: TaskStateModel.of().load(root),
      wopts: {},
      concurrency: null,
      out: () => {
      },
    });
    return DirectService.of().listSupervisorDirectives(root).filter((x) => x.arg === arg).pop();
  };

  const first = await run("[t] 第一件活", "A", "要 A");
  const second = await run("[t] 第二件活", "A", "要 A");
  assert.strictEqual(first.result.ok, true, first.result.reason);
  assert.strictEqual(second.result.ok, true, second.result.reason);

  const adhoc = DispatchReadsModel.of().readDispatches(root).filter((x) => x.source === "adhoc");
  assert.strictEqual(adhoc.length, 2, "两张都在记录里，没有并成一张");
  assert.ok(
    adhoc.every((x) => x.parent === "A"),
    "两张派单各自携带其树边，不依赖其他记录承载依赖关系",
  );

  /*
   * 对照组：同一件事没挂父节点时仍按去重判据拦下：现行语义是“拒绝重复”而非并单，
   * 所以记录里只有第一张。
   */
  const root2 = sandbox();
  const run2 = async (arg, parent) => {
    const w = DirectService.of().appendSupervisorDirective(root2, {
      action: "dispatch",
      arg, ...(parent ? {parent} : {})
    });
    assert.ok(w.ok, w.error || "");
    await __testing.applySupervisorDirectives({
      root: root2,
      policy: {},
      state: TaskStateModel.of().load(root2),
      wopts: {},
      concurrency: null,
      out: () => {
      },
    });
  };
  await run2("[t] 同一件活");
  await run2("[t] 同一件活");
  const merged = DispatchReadsModel.of().readDispatches(root2).filter((x) => x.source === "adhoc");
  assert.strictEqual(merged.length, 1, "无树边的同一件事仍然只建一张");
});

test("场景：异常中断 / 进程被杀，重启后树与队列和中断前一致", () => {
  const root = sandbox();
  put(root, "A");
  put(root, "B", {parent: "A", parent_reason: "要 A"});
  put(root, "C", {parent: "A", parent_reason: "要 A"});
  put(root, "X");

  DispatchWriteModel.of().settle(root, "A", "done", "完成");
  const before = queueAfterRestart(root);
  assert.deepStrictEqual(before, ["B", "C", "X"]);

  /* B 的进程被终止：派单留在 claimed，重启不拉起进行中派单（等待回收判定）。 */
  patch(root, "B", {status: "claimed"});
  assert.deepStrictEqual(queueAfterRestart(root), ["C", "X"], "进行中的派单不重复拉起，其余顺序不变");

  /* 回收判定为 failed，重派单按记录追加至队尾；树边随重派单保留。 */
  patch(root, "B", {status: "failed", done_at: new Date().toISOString()});
  put(root, "B2", {parent: "A", parent_reason: "要 A", lineage: "B"});
  assert.deepStrictEqual(queueAfterRestart(root), ["C", "X", "B2"], "重派的派单排到队尾，树边仍在");
});

test("场景：机器重启，换一个进程只读记录重算，树与队列完全一致", () => {
  const root = sandbox();
  put(root, "A");
  put(root, "B", {parent: "A", parent_reason: "要 A"});
  put(root, "C", {parent: "B", parent_reason: "要 B"});
  put(root, "R", {urgent: true});
  DispatchWriteModel.of().settle(root, "A", "done", "完成");
  const before = queueAfterRestart(root);
  assert.deepStrictEqual(before, ["R", "B"]);

  const script = `
    const {DispatchReadsModel} = require(${JSON.stringify(require.resolve("../dist/model/record/DispatchReadsModel.js"))});
    const {DispatchTreeRules} = require(${JSON.stringify(require.resolve("../dist/model/rules/DispatchTreeRules.js"))});
    const {PrerequisitesRules} = require(${JSON.stringify(require.resolve("../dist/model/rules/PrerequisitesRules"))});
    const rows = DispatchReadsModel.of().readDispatches(process.argv[1]);
    const sel = rows
      .map((d, i) => ({ d, i }))
      .filter((x) => x.d.status === "open" && PrerequisitesRules.of().dependenciesSettled(x.d, rows))
      .sort((a, b) => DispatchTreeRules.of().compareQueueOrder(a.d, b.d, a.i, b.i))
      .map((x) => x.d.id);
    const f = DispatchTreeRules.of().dispatchForest(rows);
    process.stdout.write(JSON.stringify({ sel, roots: f.roots, depth: f.depth, cycles: f.cycles }));
  `;
  const r = spawnSync(process.execPath, ["-e", script, root], {encoding: "utf8"});
  assert.strictEqual(r.status, 0, `子进程退出码 ${r.status}：${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.deepStrictEqual(out.sel, before, "子进程重算的队列与本进程一致");
  assert.deepStrictEqual(out.roots, ["A", "R"], "根节点一致");
  assert.strictEqual(out.depth.C, 2, "层级一致");
  assert.deepStrictEqual(out.cycles, []);
});

test("场景：插队，urgent / 置顶写在记录上，重启后仍在同一棵树里按原顺序", () => {
  const root = sandbox();
  put(root, "A");
  put(root, "B", {parent: "A", parent_reason: "要 A"});
  put(root, "C", {parent: "A", parent_reason: "要 A", urgent: true});
  put(root, "D", {parent: "A", parent_reason: "要 A", promoted_at: "2026-11-03T10:00:00.000Z", promoted_by: "user"});

  assert.deepStrictEqual(queueAfterRestart(root), ["A"], "父节点没完成，插队也进不来");
  DispatchWriteModel.of().settle(root, "A", "done", "完成");
  const after = queueAfterRestart(root);
  assert.deepStrictEqual(after, ["D", "C", "B"], "父完成后：置顶 > 插队 > 记录顺序");
  assert.deepStrictEqual(queueAfterRestart(root), after, "再重启一次顺序不变");
});

test("场景：派单失败，父节点失败期间子节点继续等，重派完成后子节点解锁", () => {
  const root = sandbox();
  put(root, "A");
  put(root, "B", {parent: "A", parent_reason: "要 A"});
  put(root, "X");
  DispatchWriteModel.of().settle(root, "A", "failed", "进程崩了");
  assert.deepStrictEqual(queueAfterRestart(root), ["X"], "A 失败，B 继续等，X 不受牵连");

  /* 重派单继承原单正文（requeueAdhoc / resetSubtree 的真实行为），派生链才认得出“同一件事”。 */
  put(root, "A2", {lineage: "A", action: "做 A", urgent: true});
  assert.deepStrictEqual(queueAfterRestart(root), ["A2", "X"], "重派的派单先进队列，B 仍等");
  DispatchWriteModel.of().settle(root, "A2", "done", "重派完成");
  assert.deepStrictEqual(queueAfterRestart(root), ["B", "X"], "同一件事的重派完成后，B 解锁");
});

test("场景：被拒之后父节点被人工结束（closed）视为已终结，子节点照常启动且不再回来", () => {
  const root = sandbox();
  put(root, "A", {status: "closed", done_at: new Date().toISOString()});
  put(root, "B", {parent: "A", parent_reason: "要 A 的产物（A 后来被关掉）"});
  put(root, "R", {status: "closed", done_at: new Date().toISOString()});

  assert.deepStrictEqual(queueAfterRestart(root), ["B"], "closed 的父节点不再阻塞子节点");
  assert.deepStrictEqual(queueAfterRestart(root), ["B"], "重启后仍是同一结果");
});

test("派单失败重派：树边（parent / parent_reason）随重派的派单保留，不静默丢依赖", () => {
  const root = sandbox();
  put(root, "A", {status: "done", done_at: new Date().toISOString()});
  put(root, "B", {
    parent: "A",
    parent_reason: "要 A 的接口",
    source: "adhoc",
    status: "failed",
    done_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
  });
  /* 重派入口已由 `requeueAdhoc` 收敛为调度层的 `requeueFailed`。 */
  __testing.requeueFailed(root, () => {
  });
  const b2 = DispatchReadsModel.of().readDispatches(root).find((x) => x.id !== "B" && x.lineage === "B");
  assert.ok(b2, "失败的派单已重派");
  assert.strictEqual(b2.parent, "A", "父节点继承");
  assert.strictEqual(b2.parent_reason, "要 A 的接口", "理由继承");
});

test("重复补派防护：链上已有 reported 待裁决单时，不再从旧 failed 单派生", () => {
  const root = sandbox();
  // 旧失败单退避窗口已过；同链已有一张补派单申报后正在等待裁决（reported）。
  put(root, "R1", {
    lineage: "R",
    status: "failed",
    done_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
  });
  put(root, "R2", {lineage: "R", status: "reported", review_note: "已处理完，等待监工裁决"});

  __testing.requeueFailed(root, () => {});

  const rows = DispatchReadsModel.of().readDispatches(root);
  assert.deepStrictEqual(rows.map((d) => d.id), ["R1", "R2"], "reported 仍在途，不得再派生新单");
});

test("重派验收结论只取监工打回 reject_note，申报 review_note 不冒充打回结论", () => {
  const accept = __testing.retryAcceptOf([
    {id: "R1", at: "2026-12-20T15:00:00.000Z", status: "failed", review_note: "工作进程的申报正文"},
    {id: "R2", at: "2026-12-20T15:10:00.000Z", status: "failed", reject_note: "仍混入旧措辞，25 个文件未改净"},
  ]);
  assert.match(accept, /^上次打回的结论：仍混入旧措辞/);
  assert.doesNotMatch(accept, /申报正文/);

  // 只有申报正文、从未被打回：不生成“上次打回的结论”段。
  assert.strictEqual(
    __testing.retryAcceptOf([
      {id: "S1", at: "2026-12-20T15:00:00.000Z", status: "failed", review_note: "申报但未获裁决"},
    ]),
    "",
  );
});

test("补派建单时把最近打回结论写入 retry_accept，申报正文只留在 review_note", () => {
  const root = sandbox();
  put(root, "T1", {
    lineage: "T",
    status: "failed",
    done_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    reject_note: "25 个文件仍混入旧措辞",
    review_note: "这是我的申报说明",
  });

  __testing.requeueFailed(root, () => {});

  const next = DispatchReadsModel.of().readDispatches(root).find((d) => d.id !== "T1");
  assert.ok(next, "失败单已补派");
  assert.match(String(next.retry_accept ?? ""), /上次打回的结论：25 个文件仍混入旧措辞/);
  assert.doesNotMatch(String(next.retry_accept ?? ""), /我的申报说明/);
});

test("PARENT 行解析：编号与理由进结构，不进气泡正文；PARENT: none 等于不挂", () => {
  const p = ParseReplyService.of().parseReply("正文\nDO: dispatch [ui] 重做顶栏\nPARENT: #03\nPARENT_REASON: 要 #03 的栅格\nATT: none");
  assert.strictEqual(p.act.action, "dispatch");
  assert.strictEqual(p.parent, "#03");
  assert.strictEqual(p.parentReason, "要 #03 的栅格");
  assert.ok(!p.reply.includes("PARENT"), "PARENT 行不进正文");

  const none = ParseReplyService.of().parseReply("DO: dispatch [x] y\nPARENT: none");
  assert.strictEqual(none.parent, undefined, "none 折成“没有父节点”");

  const zh = ParseReplyService.of().parseReply("DO: dispatch [x] y\n父节点: #02\n父节点理由: 要 #02");
  assert.strictEqual(zh.parent, "#02");
  assert.strictEqual(zh.parentReason, "要 #02");
});

test("旧记录兼容：只有一个 after 的记录按树边读，森林里仍是父子关系", () => {
  const root = sandbox();
  put(root, "A");
  put(root, "B", {after: ["A"]});
  const f = DispatchTreeRules.of().dispatchForest(DispatchReadsModel.of().readDispatches(root));
  assert.strictEqual(PrerequisitesRules.of().parentOf(DispatchReadsModel.of().readDispatches(root)[1]), "A");
  assert.deepStrictEqual(f.children.A, ["B"], "老记录进得了树视图");
  assert.deepStrictEqual(queueAfterRestart(root), ["A"]);
  DispatchWriteModel.of().settle(root, "A", "done", "完成");
  assert.deepStrictEqual(queueAfterRestart(root), ["B"]);
});

test("多前置（老 AFTER 多编号）仍按门禁等齐，但在树视图里是根（树只认单父）", () => {
  const root = sandbox();
  put(root, "A");
  put(root, "B");
  put(root, "Z", {after: ["A", "B"]});
  const rows = DispatchReadsModel.of().readDispatches(root);
  const z = rows.find((x) => x.id === "Z");
  assert.strictEqual(PrerequisitesRules.of().parentOf(z), "", "多前置没有唯一父节点");
  assert.strictEqual(PrerequisitesRules.of().dependenciesSettled(z, rows), false);
  DispatchWriteModel.of().settle(root, "A", "done", "完成");
  assert.strictEqual(PrerequisitesRules.of().dependenciesSettled(z, DispatchReadsModel.of().readDispatches(root)), false, "还差 B");
  DispatchWriteModel.of().settle(root, "B", "done", "完成");
  assert.strictEqual(PrerequisitesRules.of().dependenciesSettled(z, DispatchReadsModel.of().readDispatches(root)), true);
});
