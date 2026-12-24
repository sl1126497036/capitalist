/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {spawn} = require("node:child_process");

/*
 * 哑进程仅用于占位，测试结束必须清理：unref 只是不阻止事件循环退出，
 * 进程本身会持续运行，反复执行会留下多个常驻 node 实例。
 */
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

const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchTreeRules} = require("../dist/model/rules/DispatchTreeRules.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
const {TriageService} = require("../dist/service/judge/TriageService.js");
/*
 * 判定通道指向不存在的可执行文件：本文件验证“判定失败后如何传导”，
 * 不验证“模型是否认为应当重试”。未加拦截时，每次判定失败都会实际拉起一个模型会话。
 */
process.env.CAPITALIST_WORKER_BIN = join(tmpdir(), "no-such-worker-bin-for-cascade-test");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-cascade-"));
  RootInitModel.of().createTaskRoot({target: "失败沿树传导", policySpec: "minimal", root: base});
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(base, ".capitalist", _d), {recursive: true});
  mkdirSync(join(base, ".capitalist", "runtime"), {recursive: true});
  mkdirSync(join(base, ".capitalist", "ledger"), {recursive: true});
  mkdirSync(join(base, ".capitalist", ".root"), {recursive: true});
  return base;
}

function put(root, id, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date().toISOString(),
    stage: "S0",
    shard: "",
    action: `做 ${id}`,
    status: "open",
    lineage: id,
    ...extra,
  });
}

/** 直接改记录行（模拟进程退出后判定失败、外部改动），不改行序。 */
function patch(root, id, fields) {
  const rows = DispatchReadsModel.of().readDispatches(root).map((x) => (x.id === id ? {...x, ...fields} : x));
  JsonFileUtils.of().writeJsonl(DispatchReadsModel.of().dispatchPath(root), rows);
}

function row(root, id) {
  return DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id);
}

function fakeWorker(root, wid, dispatchId) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio: "ignore"});
  spawned.push(child);
  /* 若不 unref，该长生命周期子进程会使测试进程滞留于事件循环而无法退出。 */
  child.unref();
  const now = new Date().toISOString();
  WorkersModel.of().saveWorker(root, {
    id: wid,
    host: "custom",
    pid: child.pid,
    session: wid,
    dispatch: dispatchId,
    stage: "S0",
    shard: "",
    started_at: now,
    heartbeat_at: now,
    heartbeat_ts: Date.now() / 1000,
    status: "running",
    log: join(root, ".capitalist", "workers", wid, "output.log"),
    mode: "background",
  });
  return {id: wid, pid: child.pid, child};
}

function writeLog(root, workerId, text) {
  mkdirSync(join(root, ".capitalist", "workers", workerId), {recursive: true});
  writeFileSync(join(root, ".capitalist", "workers", workerId, "output.log"), text, "utf8");
}

function events(root, name) {
  return JsonFileUtils.of().readJsonl(join(root, ".capitalist", "ledger", "events.jsonl")).filter((e) => e.event === name);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const quiet = () => {
};

/* ask 异步化后，级联转人工在同步段只写 ask_pending；端到端用例用桩替代调度层补问句。 */
function stubComposeAsk(impl) {
  const svc = TriageService.of();
  const prev = svc.composeAsk;
  svc.composeAsk = impl;
  return () => {
    svc.composeAsk = prev;
  };
}

const settleAsks = () => new Promise((resolve) => setTimeout(resolve, 10));

/** 一条“父节点带一条链”的标准现场：父已失败两次，第三次正运行中，下面挂两代子孙。 */
function scene(root, {log = "worker 崩了：unexpected exit"} = {}) {
  put(root, "P0", {status: "failed", note: "第一次：启动即退", done_at: new Date().toISOString()});
  put(root, "P1", {status: "failed", note: "第二次：又退", done_at: new Date().toISOString(), attempt: 2});
  put(root, "P2", {
    status: "claimed",
    attempt: 3,
    lineage: "P0",
    worker: "W-p2",
    claimed_at: new Date().toISOString(),
    title: "父节点",
  });
  patch(root, "P0", {lineage: "P0"});
  patch(root, "P1", {lineage: "P0"});

  put(root, "C1", {status: "open", parent: "P2", parent_reason: "要 P2 的产物"});
  put(root, "C2", {status: "claimed", parent: "P2", parent_reason: "要 P2 的产物", worker: "W-c2"});
  put(root, "G1", {status: "open", parent: "C1", parent_reason: "要 C1 的产物"});
  /* 已完成的子孙：既成事实，不许被改成失败。 */
  put(root, "D1", {status: "done", parent: "P2", parent_reason: "要 P2 的产物"});
  /* 另一棵树：与这棵子树无关，不该被牵连。 */
  put(root, "T2", {status: "open"});

  const p2 = fakeWorker(root, "W-p2", "P2");
  writeLog(root, "W-p2", log);
  const c2 = fakeWorker(root, "W-c2", "C2");
  return {p2, c2};
}

test("父节点第三次失败：整棵子树判定失败、运行中的子进程被停、不再有重试", async () => {
  const root = sandbox();
  const {c2} = scene(root);
  const before = DispatchReadsModel.of().readDispatches(root).length;

  const ok = __testing.failDispatchAndJudge(
    root,
    row(root, "P2"),
    "worker 进程退出（code 1）",
    quiet,
  );
  assert.equal(ok, true, "父节点应被结束");

  assert.equal(row(root, "P2").status, "failed", "父节点失败");

  for (const id of ["C1", "C2", "G1"]) {
    const r = row(root, id);
    assert.equal(r.status, "failed", `${id} 应级联判为失败（含孙子）`);
    assert.equal(r.retry_verdict, "give_up", `${id} 不许再重试`);
    assert.equal(r.cascade_from, "P2", `${id} 要记下是哪个祖先断的`);
  }

  assert.equal(row(root, "D1").status, "done", "已完成的子孙不动");
  assert.equal(row(root, "T2").status, "open", "其他树不受牵连");

  /*
   * 子进程由测试自行启动：发送 SIGTERM 后须等事件循环处理一次 SIGCHLD 才会回收，
   * 未回收的僵尸进程 kill(pid, 0) 仍返回成功。等一拍再判活，验的才是“进程真的被停”。
   */
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(c2.pid), false, "运行中的子进程必须停止");

  const ev = events(root, "dispatch_cascade_failed");
  assert.equal(ev.length, 1, "级联要记一条事件");
  assert.equal(ev[0].ancestor, "P2");
  assert.deepStrictEqual(ev[0].nodes.sort(), ["C1", "C2", "G1"]);
  assert.deepStrictEqual(ev[0].stopped_workers, ["W-c2"]);

  /* 不再重试：没有新增派单，子树里也没有任何一张回到可派状态。 */
  assert.equal(DispatchReadsModel.of().readDispatches(root).length, before, "级联不新开派单");
  assert.equal(
    DispatchReadsModel.of().readDispatches(root).filter((d) => ["C1", "C2", "G1"].includes(d.id) && d.status === "open").length,
    0,
    "子树里不应留下可派节点",
  );
});

test("未达上限不级联：第二次失败仅结束目标派单", () => {
  const root = sandbox();
  put(root, "P0", {status: "claimed", lineage: "P0", worker: "W-p0"});
  put(root, "C1", {status: "open", parent: "P0", parent_reason: "要 P0 的产物"});
  writeLog(root, "W-p0", "boom");
  fakeWorker(root, "W-p0", "P0");

  __testing.failDispatchAndJudge(root, row(root, "P0"), "worker 进程退出（code 1）", quiet);

  assert.equal(row(root, "P0").status, "failed");
  assert.equal(row(root, "C1").status, "open", "没到上限，子节点仍等待父节点");
  assert.equal(events(root, "dispatch_cascade_failed").length, 0);
});

test("普通失败写根因诊断：异常退出、无产出、额度中断都落 dispatch_failure_diagnosed", () => {
  const cases = [
    {note: "worker 进程退出（code 1）", log: "boom", cause: "unknown"},
    {note: "工作进程没有输出就退出", log: "", cause: "unknown"},
    {note: "额度已用尽，请稍后再试", log: "HTTP 429 quota exhausted", cause: "model_down"},
  ];
  for (const c of cases) {
    const root = sandbox();
    put(root, "P0", {status: "claimed", lineage: "P0", worker: "W-p0"});
    if (c.log) writeLog(root, "W-p0", c.log);

    __testing.failDispatchAndJudge(root, row(root, "P0"), c.note, quiet);

    assert.equal(row(root, "P0").status, "failed", `${c.note}：判为失败`);
    const diagnosed = events(root, "dispatch_failure_diagnosed");
    assert.equal(diagnosed.length, 1, `${c.note}：失败即诊断一次`);
    assert.equal(diagnosed[0].dispatch, "P0", `${c.note}：可按派单回查`);
    assert.equal(diagnosed[0].cause, c.cause, `${c.note}：根因分类`);
    assert.ok(String(diagnosed[0].summary ?? "").length > 0, `${c.note}：带可展示结论`);
    assert.ok("evidence" in diagnosed[0], `${c.note}：带判断依据字段`);
  }
});

test("诊断未能定位原因：登记待裁决并标记阻塞，等待人工处理", async () => {
  const root = sandbox();
  scene(root, {log: "一些没头没尾的输出\n第二个 worker 崩了"});

  __testing.cascadeFailure(root, row(root, "P2"), 3, quiet);

  // 同步段只落 ask_pending 事件：触发点在级联处理链里，无法等待模型补问句。
  const pending = events(root, "ask_pending");
  assert.equal(pending.length, 1, "要登记一条待裁决问题");
  assert.match(String(pending[0].ask_key), /^cascade:P2:/);
  assert.equal(pending[0].cause, "cascade");
  assert.equal(pending[0].dispatch, "P2");
  assert.match(String(pending[0].summary), /级联失败 P2/);
  assert.ok(
    Array.isArray(pending[0].facts) && pending[0].facts.some((f) => /诊断原因/.test(String(f))),
    "待裁决问题要带上诊断原因与依据",
  );

  const st = TaskStateModel.of().load(root);
  assert.equal(st.blockers.length, 1, "应标记阻塞，否则宽限期后派单会自行重启");
  assert.equal(st.blockers[0].type, "cascade");

  assert.equal(events(root, "dispatch_cascade_diagnosed")[0].cause, "unknown");
  assert.equal(events(root, "dispatch_cascade_escalated").length, 1);
  assert.equal(row(root, "P2").retry_verdict, "give_up", "父节点不许被自动重试");

  // 后台补生成后，待裁决事由要真正进入 inbox；调度层不可用时按事由摘要兜底成自由作答。
  const restore = stubComposeAsk(async () => ({question: "", options: [], why: "", fallback: true, error: "test"}));
  try {
    await TriageService.of().composePendingAsks(root, quiet);
    await settleAsks();
  } finally {
    restore();
  }
  const asks = InboxModel.of().openInboxAsks(root);
  assert.equal(asks.length, 1, "待生成提问最终落成一条 inbox 问题");
  assert.match(String(asks[0].text), /级联失败 P2/);
  assert.equal(asks[0].dispatch, "P2");
});

test("被拒（权限/凭证）：不进行自动重试，直接转人工", () => {
  const root = sandbox();
  scene(root, {log: "请求失败：403 forbidden，permission denied"});

  __testing.cascadeFailure(root, row(root, "P2"), 3, quiet);

  assert.equal(events(root, "dispatch_cascade_diagnosed")[0].cause, "denied");
  assert.equal(events(root, "dispatch_subtree_reset").length, 0, "被拒不重跑");
  const pending = events(root, "ask_pending");
  assert.equal(pending.length, 1, "被拒直接登记待裁决问题");
  assert.equal(pending[0].cause, "cascade");
  assert.equal(pending[0].dispatch, "P2");
});

test("上下文超限：重置子树并重新运行一次，父节点换用新派单、子节点回到可派", () => {
  const root = sandbox();
  scene(root, {log: "Error: context window exceeded (maximum context length is 200000 tokens)"});

  __testing.cascadeFailure(root, row(root, "P2"), 3, quiet);

  assert.equal(events(root, "dispatch_cascade_diagnosed")[0].cause, "context_overflow");
  const reset = events(root, "dispatch_subtree_reset");
  assert.equal(reset.length, 1, "可修原因要重置重跑");
  assert.equal(reset[0].resets, 1);

  const nextId = reset[0].replacement;
  const next = row(root, nextId);
  assert.ok(next, "父节点要有后续派单");
  assert.equal(next.status, "open");
  assert.equal(next.source, "requeue");
  assert.equal(next.lineage, "P0", "派生链不变：门禁靠派生链认前置");
  assert.equal(next.attempt, 4, "第 4 次尝试");

  for (const id of ["C1", "C2", "G1"]) {
    const r = row(root, id);
    assert.equal(r.status, "open", `${id} 回到可派状态`);
    assert.equal(r.retry_verdict, "retry", `${id} 允许重跑`);
  }
  assert.equal(row(root, "C1").parent, nextId, "直接子节点的树边改挂到新父单");
  assert.equal(row(root, "G1").parent, "C1", "孙节点的边不变（其父节点仍在）");
});

test("用量元数据不算上下文超限：日志里的 contextWindow 不触发换会话", () => {
  const root = sandbox();
  // 真实日志末尾即此类用量 JSON：该内容是收工统计，并非报错。
  scene(root, {
    log: '{"usage":{"input_tokens":11448339,"output_tokens":74470},"modelUsage":{"hy4flash-free":{"inputTokens":35779,"contextWindow":960000,"maxOutputTokens":64000}},"_meta":{"codebuddy.ai/contextUsed":248692}}',
  });

  __testing.cascadeFailure(root, row(root, "P2"), 3, quiet);

  assert.equal(events(root, "dispatch_cascade_diagnosed")[0].cause, "unknown", "没有错误措辞就不能判超限");
  assert.equal(events(root, "dispatch_subtree_reset").length, 0, "不因误判换会话重跑");
});

test("原因可修复但已自动重置过一次：不再重新运行，转人工", () => {
  const root = sandbox();
  scene(root, {log: "socket hang up"});
  patch(root, "P2", {cascade_resets: 1});

  __testing.cascadeFailure(root, row(root, "P2"), 3, quiet);

  assert.equal(events(root, "dispatch_subtree_reset").length, 0, "第二次不再自动重跑");
  const escalated = events(root, "dispatch_cascade_escalated");
  assert.equal(escalated.length, 1);
  assert.match(String(escalated[0].why), /已自动重置过 1 次/, "转人工说明要讲清已自动重置的次数");
  assert.equal(events(root, "ask_pending").length, 1, "同时登记待裁决问题");
});

test("descendantsOf 取全部后代（不只直接子节点），成环不陷入死循环", () => {
  const root = sandbox();
  put(root, "A");
  put(root, "B", {parent: "A", parent_reason: "要 A"});
  put(root, "C", {parent: "B", parent_reason: "要 B"});
  put(root, "D", {parent: "A", parent_reason: "要 A"});
  put(root, "X", {parent: "Y", parent_reason: "环"});
  put(root, "Y", {parent: "X", parent_reason: "环"});

  const rows = DispatchReadsModel.of().readDispatches(root);
  assert.deepStrictEqual(DispatchTreeRules.of().descendantsOf(rows, "A"), ["B", "D", "C"]);
  assert.deepStrictEqual(DispatchTreeRules.of().descendantsOf(rows, "C"), []);
  assert.deepStrictEqual(DispatchTreeRules.of().descendantsOf(rows, "X"), ["Y"]);
});
