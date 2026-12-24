/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 任务树重构：一次完整的冻结 -> 更正 -> 合并 -> 核对后放行。
 *
 * 断言集中在验收判据上：
 *   - 冻结期没有新进程/新认领（记录里的 violations 为空，worker 列表没有新增）；
 *   - 界面暂停开关没有被触发（pause.json 不存在，记录里 pause_switch=off）；
 *   - 重构后未完工根只剩一个；
 *   - 状态更正清单与改挂/并入清单逐条写在记录里，可回查。
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawn} = require("node:child_process");

// 占位进程由本文件统一收尾：unref 不结束进程，漏杀会累积为常驻 node。
const spawned = [];
test.after(() => {
  for (const c of spawned) {
    try {
      c.kill("SIGKILL");
    } catch {
      /* 已经退出 */
    }
  }
});

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {ProcessStore} = require("../dist/domain/worker/ProcessStore.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {GroupsModel} = require("../dist/model/record/GroupsModel.js");
const {ledger} = require("../dist/model/record/PathLayoutModel.js");

const {FreezeModel} = require("../dist/model/record/FreezeModel.js");
const {PauseModel} = require("../dist/model/record/PauseModel.js");
const {TreeRestructureRules} = require("../dist/model/rules/TreeRestructureRules.js");
const {TreeRestructureService} = require("../dist/service/loop/TreeRestructureService.js");
const {DependencyRules} = require("../dist/model/rules/DependencyRules.js");
const {GroupOpsModel} = require("../dist/model/dispatch/GroupOpsModel.js");
const {DispatchPhase} = require("../dist/service/loop/phases/DispatchPhase.js");
const dispatchPhase = {run: (ctx) => DispatchPhase.of().run(ctx)};
const {TreeCommand} = require("../dist/api/cli/cmd/TreeCommand.js");

function sandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "capitalist-restructure-"));
  RootInitModel.of().createTaskRoot({target: "重构任务树", policySpec: "minimal", root: base});
  return base;
}

function put(root, id, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date(Date.now() - 60 * 60_000).toISOString(),
    action: `做 ${id}`,
    status: "open",
    lineage: id,
    ...extra,
  });
}

function rowsById(root) {
  return new Map(DispatchReadsModel.of().readDispatches(root).map((d) => [String(d.id), d]));
}

function startWorker(root, workerId, dispatchId) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio: "ignore"});
  spawned.push(child);
  child.on("exit", () => {
  });
  child.unref();
  WorkersModel.of().registerWorker(root, {
    id: workerId,
    host: "test",
    pid: child.pid,
    session: workerId,
    dispatch: dispatchId,
    started_at: new Date().toISOString(),
    heartbeat_at: new Date().toISOString(),
    heartbeat_ts: Date.now() / 1000,
    status: "running",
    log: path.join(root, ".capitalist", "workers", workerId, "output.log"),
  });
  return child;
}

function readRecord(root) {
  const lines = fs
    .readFileSync(ledger.restructure(root), "utf8")
    .split("\n")
    .filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

test("完整跑一次：冻结、更正状态、旧尝试退出、改挂、合并成单根、核对后放行", async () => {
  const root = sandbox();
  const child = startWorker(root, "1-P1", "A1");

  put(root, "A1", {status: "claimed", worker: "1-P1", claimed_at: new Date().toISOString()});
  put(root, "B1");
  put(root, "P1");
  put(root, "Q1");
  /* 已上报完成、进程已退出、裁决一直没落盘：按真实完成情况更正。 */
  put(root, "C1", {
    status: "reported",
    reported_at: new Date(Date.now() - 20 * 60_000).toISOString(),
    report_evidence: "产出物在 reports/c1.md",
    worker: "2-P1",
  });
  WorkersModel.of().registerWorker(root, {
    id: "2-P1",
    host: "test",
    pid: 0,
    session: "2-P1",
    dispatch: "C1",
    started_at: new Date(Date.now() - 30 * 60_000).toISOString(),
    heartbeat_at: new Date(Date.now() - 20 * 60_000).toISOString(),
    heartbeat_ts: (Date.now() - 20 * 60_000) / 1000,
    status: "exited",
    log: path.join(root, ".capitalist", "workers", "2-P1", "output.log"),
  });
  /* 同一派生链：旧尝试失败，后一次已完成 -> 旧尝试退出树。 */
  put(root, "S1", {
    status: "failed",
    lineage: "S",
    done_at: new Date(Date.now() - 50 * 60_000).toISOString(),
    at: new Date(Date.now() - 60 * 60_000).toISOString(),
  });
  put(root, "S2", {
    status: "done",
    lineage: "S",
    at: new Date(Date.now() - 40 * 60_000).toISOString(),
    done_at: new Date(Date.now() - 30 * 60_000).toISOString(),
  });

  const before = TreeRestructureRules.of().plan(root, {});
  assert.deepStrictEqual(before.errors, [], "计划应通过");
  assert.ok(before.rootsBefore.length > 1, "开始前有多个未完工根");

  const r = TreeRestructureService.of().runRestructure(root, {
    apply: true,
    by: "test",
    reason: "把并行的多棵树合并为一棵",
    input: {rehang: [{id: "Q1", parent: "P1", why: "Q1 要用 P1 的产出"}]},
  });

  assert.strictEqual(r.ok, true, `重构应通过：${JSON.stringify(r.plan.errors)} ${r.error}`);
  assert.strictEqual(r.dry, false);

  /* 1. 冻结：进程已退回队列并退出，标记已删除。 */
  assert.strictEqual(r.freeze.workers.length, 1, "冻结时有一个运行中的进程");
  assert.strictEqual(r.record.freeze.requeued.includes("A1"), true, "A1 被退回队列");
  assert.strictEqual(FreezeModel.of().readFreeze(root), null, "解冻后标记已删除");
  /* 子进程是被本测试拉起的：同步阻塞结束后事件循环才回收，等 exit 再判活。 */
  child.ref();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  assert.strictEqual(ProcessStore.of().pidAlive(child.pid), false, "工作进程已退出");
  assert.strictEqual(WorkersModel.of().listWorkers(root).filter((w) => w.status === "running").length, 0, "没有仍在运行的进程");

  /* 2. 冻结期间无新派单派出。 */
  assert.deepStrictEqual(r.verification.violations, [], "冻结期间没有新进程或新认领");
  assert.strictEqual(r.record.freeze.workers.length, 1, "冻结后没有再拉起进程");
  assert.strictEqual(WorkersModel.of().listWorkers(root).length, 2, "worker 记录没有新增（运行中的一个 + 已退出的一个）");

  /* 3. 界面暂停开关未被触发。 */
  assert.strictEqual(PauseModel.of().readPause(root), null, "没有写 pause.json");
  assert.strictEqual(fs.existsSync(PauseModel.of().pausePath(root)), false, "pause.json 不存在");
  assert.strictEqual(r.verification.pause_switch, "off");

  /* 4. 状态更正与旧尝试退出。 */
  const rows = rowsById(root);
  assert.strictEqual(rows.get("C1").status, "done", "已上报完成的 C1 更正为 done");
  assert.match(String(rows.get("C1").note), /重构核对/);
  assert.strictEqual(rows.get("S1").status, "canceled", "旧尝试 S1 退出树");
  assert.match(String(rows.get("S1").note), /重构核对/);

  /* 5. 改挂与合并：只剩一个未完工根，且是新建的组。 */
  assert.strictEqual(r.record.rehangs.length, 1, "改挂清单一条");
  assert.deepStrictEqual(
    {id: r.record.rehangs[0].id, from: r.record.rehangs[0].from, to: r.record.rehangs[0].to},
    {id: "Q1", from: "", to: "P1"},
  );
  assert.strictEqual(rows.get("Q1").parent, "P1");

  assert.strictEqual(r.record.roots_after.length, 1, "重构后未完工根只剩一个");
  const onlyRoot = r.record.roots_after[0];
  assert.match(onlyRoot, /^G\d+$/, "唯一的根是合并组");
  assert.strictEqual(r.record.created_group, onlyRoot);
  const groups = GroupsModel.of().readGroups(root);
  assert.ok(groups.some((g) => g.id === onlyRoot && g.created_by === "restructure"), "组已落盘");
  for (const id of ["A1", "B1", "P1"]) {
    assert.strictEqual(rows.get(id).group, onlyRoot, `${id} 已并入合并组`);
  }
  assert.ok(r.record.memberships.some((m) => m.id === "A1" && m.group === onlyRoot), "并入清单含 A1");
  assert.ok(r.record.memberships.some((m) => m.id === "B1" && m.group === onlyRoot), "并入清单含 B1");

  /* 6. 边界：已收尾的结论没被改。 */
  assert.strictEqual(rows.get("S2").status, "done");
  assert.strictEqual(r.verification.settled_preserved, true);
  assert.deepStrictEqual(r.verification.violations, []);

  /* 7. 记录可回查：一行完整执行，前后对照与两份清单都在。 */
  const rec = readRecord(root);
  assert.strictEqual(rec.record_path, ledger.restructure(root));
  assert.strictEqual(rec.roots_after.length, 1);
  assert.ok(rec.before.length >= 6 && rec.after.length >= 6, "前后对照都有");
  assert.ok(rec.corrections.some((c) => c.id === "C1" && c.to === "done"), "状态更正清单含 C1");
  assert.ok(rec.superseded.some((s) => s.id === "S1"), "被取代清单含 S1");
  assert.ok(rec.rehangs.some((x) => x.id === "Q1"), "改挂清单含 Q1");
  assert.ok(rec.memberships.some((m) => m.id === "A1"), "并入清单含 A1");
  assert.strictEqual(rec.pause_switch, "off");
  assert.strictEqual(rec.verification.single_root, true);
  assert.strictEqual(rec.verification.settled_preserved, true);
  assert.ok(rec.freeze.at && rec.freeze.released_at, "冻结与放行时刻都在记录里");
});

test("拒绝（前三类）：父已收尾不挂、成环、组内父不一致；拒绝时不冻结也不改记录", () => {
  const root = sandbox();
  put(root, "D1", {status: "done", done_at: new Date().toISOString()});
  put(root, "C1");
  put(root, "A1");
  put(root, "B1", {parent: "A1"});

  const settledParent = TreeRestructureRules.of().plan(root, {rehang: [{id: "C1", parent: "D1", why: "要 D1 的产出"}]});
  assert.strictEqual(settledParent.ok, false);
  assert.ok(
    settledParent.errors.some((e) => e.id === "C1" && /已收尾/.test(e.reason)),
    `应拒绝父已收尾：${JSON.stringify(settledParent.errors)}`,
  );

  const cycle = TreeRestructureRules.of().plan(root, {
    rehang: [{
      id: "A1",
      parent: "B1",
      why: "B1 要等 A1，反向挂回去"
    }]
  });
  assert.strictEqual(cycle.ok, false);
  assert.ok(cycle.errors.some((e) => e.id === "A1" && /成环/.test(e.reason)), "应拒绝成环");

  const made = GroupsModel.of().issueGroupNo(root, {title: "并行组", created_by: "test"});
  assert.ok(made.ok);
  put(root, "M1", {group: made.group.id});
  put(root, "M2", {group: made.group.id});
  put(root, "P1");
  const mixedGroup = TreeRestructureRules.of().plan(root, {rehang: [{id: "M1", parent: "P1", why: "只挂一个成员"}]});
  assert.strictEqual(mixedGroup.ok, false);
  assert.ok(
    mixedGroup.errors.some((e) => e.id === made.group.id && /父节点不一致/.test(e.reason)),
    "应拒绝同组父不一致",
  );

  /* 拒绝路径不写冻结标记、不改动记录。 */
  assert.strictEqual(FreezeModel.of().readFreeze(root), null);
  const rows = rowsById(root);
  assert.strictEqual(String(rows.get("C1").parent ?? ""), "");
  assert.strictEqual(String(rows.get("A1").parent ?? ""), "");
  assert.strictEqual(String(rows.get("M1").parent ?? ""), "");
});

test("拒绝（第四类）：目标缺失或组已取消；拒绝时不冻结也不改记录", () => {
  const root = sandbox();
  put(root, "A1");

  /* 父节点不在记录里：写错的编号无法挂载。 */
  const missing = TreeRestructureRules.of().plan(root, {rehang: [{id: "A1", parent: "Z9", why: "以为有这张单"}]});
  assert.strictEqual(missing.ok, false);
  assert.ok(
    missing.errors.some((e) => e.id === "A1" && /不在记录里/.test(e.reason)),
    `应拒绝目标缺失：${JSON.stringify(missing.errors)}`,
  );

  /* 组已取消：挂在组下的下游按已收尾放行，不能再作为父节点。 */
  const made = GroupsModel.of().issueGroupNo(root, {title: "已取消组", created_by: "test"});
  assert.ok(made.ok);
  put(root, "N1", {group: made.group.id});
  GroupsModel.of().writeGroups(
    root,
    GroupsModel.of().readGroups(root).map((g) => (g.id === made.group.id ? {...g, state: "canceled"} : g)),
  );

  const dissolved = TreeRestructureRules.of().plan(root, {
    rehang: [{
      id: "A1",
      parent: made.group.id,
      why: "想挂到旧组"
    }]
  });
  assert.strictEqual(dissolved.ok, false);
  assert.ok(
    dissolved.errors.some((e) => e.id === "A1" && /已收尾（已取消）/.test(e.reason)),
    `应拒绝组已取消：${JSON.stringify(dissolved.errors)}`,
  );

  /* 拒绝路径不写冻结标记、不改动记录。 */
  assert.strictEqual(FreezeModel.of().readFreeze(root), null);
  assert.strictEqual(String(rowsById(root).get("A1").parent ?? ""), "");
  assert.strictEqual(
    GroupsModel.of().readGroups(root).find((g) => g.id === made.group.id)?.state,
    "canceled",
    "组的取消状态没有被改写",
  );
});

test("默认只出计划：不冻结、不写记录", () => {
  const root = sandbox();
  put(root, "A1");
  put(root, "B1");
  const r = TreeRestructureService.of().runRestructure(root, {input: {}});
  assert.strictEqual(r.dry, true);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(FreezeModel.of().readFreeze(root), null, "没有冻结");
  assert.strictEqual(fs.existsSync(ledger.restructure(root)), false, "没有写重构记录");
  assert.strictEqual(rowsById(root).get("A1").group, undefined);
});

test("人工更正为完成必须给依据", () => {
  const root = sandbox();
  put(root, "A1");
  const missing = TreeRestructureRules.of().plan(root, {complete: [{id: "A1"}]});
  assert.strictEqual(missing.ok, false);
  assert.ok(missing.errors.some((e) => /依据/.test(e.reason)), "缺依据应拒绝");
  const withWhy = TreeRestructureRules.of().plan(root, {complete: [{id: "A1", why: "核对产出物后确认已完成"}]});
  assert.strictEqual(withWhy.ok, true);
  assert.strictEqual(withWhy.corrections[0].id, "A1");
});

test("冻结期调度阶段不派出新派单：step 收到 paused=true，且不修改暂停开关", () => {
  const root = sandbox();
  FreezeModel.of().writeFreeze(root, {
    at: new Date().toISOString(),
    by: "test",
    reason: "重构",
    workers: [],
    requeued: []
  });

  const calls = [];
  const rt = {
    root,
    deps: {
      step: (input) => {
        calls.push(input.paused === true);
        return "continue";
      },
    },
    printStatus: () => {
    },
  };
  const ctx = {
    rt, policy: {}, chosenHost: {}, capacity: 1, wopts: {}, detail: () => {
    }, pause: null, verdict: "continue"
  };
  const r = dispatchPhase.run(ctx);
  assert.strictEqual(r.kind, "next");
  assert.deepStrictEqual(calls, [true], "冻结时 step 的 paused 参数为 true：本轮只结算、不拉起新进程");
  assert.strictEqual(PauseModel.of().readPause(root), null, "冻结不写 pause.json");
  assert.strictEqual(fs.existsSync(PauseModel.of().pausePath(root)), false);

  FreezeModel.of().writeFreeze(root, {
    at: new Date().toISOString(),
    by: "test",
    reason: "对照",
    workers: [],
    requeued: []
  });
  FreezeModel.of().clearFreeze(root);
  dispatchPhase.run(ctx);
  assert.deepStrictEqual(calls, [true, false], "解冻后恢复正常派单");
});

test("等裁决的进程只结束，不退回重派：上报证据与状态都保留", () => {
  const root = sandbox();
  startWorker(root, "1-P1", "A1");
  put(root, "A1", {
    status: "reported",
    worker: "1-P1",
    reported_at: new Date().toISOString(),
    report_evidence: "产出物在 reports/a1.md",
  });

  const r = TreeRestructureService.of().runRestructure(root, {apply: true, by: "test"});
  assert.strictEqual(r.ok, true, `${JSON.stringify(r.plan.errors)} ${r.error}`);
  assert.strictEqual(r.record.freeze.requeued.includes("A1"), false, "没有退回重派");
  const row = rowsById(root).get("A1");
  assert.strictEqual(row.status, "reported", "派单仍停在待裁决");
  assert.strictEqual(row.report_evidence, "产出物在 reports/a1.md", "上报证据保留");
  assert.strictEqual(r.record.corrections.length, 0, "刚上报的不在这次更正里");
});

test("CLI 入口：capitalist tree restructure --apply 可贯通并打印记录位置", () => {
  const root = sandbox();
  put(root, "A1");
  put(root, "B1");

  let out = "";
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (s) => {
    out += String(s);
    return true;
  };
  let code = 0;
  try {
    code = TreeCommand.of().cmdTree(
      {cmd: "tree", positional: ["restructure"], flags: {root, apply: true, reason: "CLI 冒烟"}},
      root,
    );
  } finally {
    process.stdout.write = orig;
  }

  assert.strictEqual(code, 0, out);
  assert.match(out, /重构计划/);
  assert.match(out, /核对：/);
  assert.match(out, new RegExp(`记录：${ledger.restructure(root).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(out, /已解冻放行/);
  assert.ok(fs.existsSync(ledger.restructure(root)), "记录已落盘");
  const rec = readRecord(root);
  assert.strictEqual(rec.reason, "CLI 冒烟");
  assert.strictEqual(rec.roots_after.length, 1);
});

test("改挂到派单父节点：旧父的遗留前置一并清理，不再两边等", () => {
  const root = sandbox();
  put(root, "P0");
  put(root, "P1");
  put(root, "Q1", {after: ["P0"]});

  const plan = TreeRestructureRules.of().plan(root, {rehang: [{id: "Q1", parent: "P1", why: "改等 P1 的产出"}]});
  assert.deepStrictEqual(plan.errors, []);
  const applied = TreeRestructureService.of().applyRestructure(root, plan);
  assert.strictEqual(applied.ok, true, applied.error);

  const q1 = rowsById(root).get("Q1");
  assert.strictEqual(q1.parent, "P1");
  assert.strictEqual(q1.after, undefined, "旧父边不保留在 after 中");
  const rows = DispatchReadsModel.of().readDispatches(root);
  assert.deepStrictEqual(DependencyRules.of().pendingOf(q1, rows, GroupOpsModel.of().groupIndexFrom(root, rows)), ["P1"], "只等新父");
});

test("同一位置重复改挂：不再产生计划行与改动", () => {
  const root = sandbox();
  put(root, "P0");
  put(root, "Q1", {parent: "P0", parent_reason: "原有依据"});

  const plan = TreeRestructureRules.of().plan(root, {rehang: [{id: "Q1", parent: "P0", why: "重复执行同一份计划"}]});
  assert.deepStrictEqual(plan.errors, []);
  assert.deepStrictEqual(plan.rehangs, [], "位置未变则不记录改挂");
  assert.deepStrictEqual(plan.patches, []);
  assert.strictEqual(TreeRestructureService.of().applyRestructure(root, plan).changed, 0);
  assert.strictEqual(rowsById(root).get("Q1").parent_reason, "原有依据", "不改写已有的理由");
});

