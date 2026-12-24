/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync, mkdtempSync} = require("node:fs");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const PKG = __dirname + "/..";
const {SupervisorLogService} = require("../dist/service/board/message/SupervisorLogService.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DirectivesModel} = require("../dist/model/dispatch/DirectivesModel.js");
const {DirectiveRefRules} = require("../dist/model/rules/DirectiveRefRules.js");
const {DirectivesService} = require("../dist/service/loop/DirectivesService.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {HookDispatchGateway} = require("../dist/adapter/agent/HookDispatchGateway.js");
const {AgentRegistry} = require("../dist/adapter/agent/AgentRegistry.js");
const {MessageStreamService} = require("../dist/service/board/message/MessageStreamService.js");

const {CacheService} = require("../dist/service/board/CacheService.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const {ThreadNoService} = require("../dist/service/usage/ThreadNoService.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
const {RetryService} = require("../dist/service/loop/phases/scheduling/RetryService.js");
const hook = AgentRegistry.of().byId("generic").hook;
/**
 * 端口：技能根留空（不依赖开发者家目录下的 skills/ 是否存在），
 * 领取插话接真实 Service：本文件测的是送达通道，不是端口装配。
 */
const PORTS = {
  skillRoots: () => ({skills: [], cache: []}),
  claimDirectives: DirectivesService.of().claimDirectives.bind(DirectivesService.of()),
};

/**
 * 建沙箱：任务根标记与“监工在线”记录都必须有。
 *
 * `findRoot` 认 `.capitalist/.root`，没有标记文件时 hook 直接放行；监工不在线时
 * hook 也不接管执行中的送达。两者缺一，本文件所测通道便无法贯通。
 */
function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-append-"));
  RootInitModel.of().createTaskRoot({target: "追加消息测试", policySpec: "minimal", root: base});
  mkdirSync(join(base, ".capitalist", ".root"), {recursive: true});
  JsonFileUtils.of().writeJson(join(base, ".capitalist", "runtime", "supervisor.json"), {
    status: "running",
    pid: process.pid,
    tick_sec: 5,
    heartbeat_ts: Date.now() / 1000,
  });
  return base;
}

function seedDispatch(root, extra = {}) {
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-append1",
    at: new Date().toISOString(),
    stage: "S0",
    shard: "a",
    action: "改 A",
    status: "claimed",
    lineage: "D-append1",
    ...extra,
  });
}

function workerEvent(root, overrides = {}) {
  return {
    point: "on_action",
    native: "PreToolUse",
    sessionId: "sess-1",
    cwd: root,
    tool: "Bash",
    toolInput: {command: "npm test"},
    transcript: "",
    prompt: "",
    ...overrides,
  };
}

function withWorkerEnv(root, fn) {
  const saved = {
    CAPITALIST_ROOT: process.env.CAPITALIST_ROOT,
    CAPITALIST_WORKER_ID: process.env.CAPITALIST_WORKER_ID,
    CAPITALIST_DISPATCH_ID: process.env.CAPITALIST_DISPATCH_ID,
  };
  process.env.CAPITALIST_ROOT = root;
  process.env.CAPITALIST_WORKER_ID = "W-append";
  process.env.CAPITALIST_DISPATCH_ID = "D-append1";
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("执行中的派单：hook 在下一次工具调用前送达追加内容，模型续跑保持不中断", () => {
  const root = sandbox();
  seedDispatch(root);
  DirectivesService.of().appendDirective(root, {text: "把重试间隔改成 5 秒", shard: "a"});

  withWorkerEnv(root, () => {
    const r = HookDispatchGateway.of().dispatch(hook, workerEvent(root), PORTS);
    if (hook.structuredDeny) {
      assert.equal(r.code, 0, "送达采用结构化拒绝，退出码 0");
      assert.ok(r.stdout && r.stdout.includes("把重试间隔改成 5 秒"), "追加原文必须出现在拒绝理由里");
      assert.ok(r.stdout.includes("D-append1"), "理由里写明属于哪个派单");
      assert.ok(r.stdout.includes("permissionDecision"), "按宿主协议输出结构化拒绝");
    } else {
      assert.equal(r.code, 2, "对无结构化输出的宿主，以退出码 2 阻断并送达");
    }
  });

  const row = DirectivesModel.of().listDirectives(root)[0];
  assert.equal(row.consumed, true, "送达即认领：同一句话不能反复送达");
  assert.equal(row.consumed_by, "D-append1", "留痕：记录所属派单");
  assert.ok(row.consumed_at, "留痕：送达时刻");
  assert.equal(row.consumed_via, "hook", "留痕：执行中送达，非启动带入");
});

test("送达之后不再重复：第二次工具调用放行，插话保持已消费", () => {
  const root = sandbox();
  seedDispatch(root);
  DirectivesService.of().appendDirective(root, {text: "追加内容", shard: "a"});

  withWorkerEnv(root, () => {
    HookDispatchGateway.of().dispatch(hook, workerEvent(root), PORTS);
    const r2 = HookDispatchGateway.of().dispatch(hook, workerEvent(root, {sessionId: "sess-2"}), PORTS);
    assert.ok(!r2.stdout || !r2.stdout.includes("追加内容"), "同一句话只能送达一次");
  });
  assert.equal(DirectivesModel.of().listDirectives(root)[0].consumed, true);
});

test("其他派单的消息不串：派生链不匹配的插话，当前派单不认领", () => {
  const root = sandbox();
  seedDispatch(root, {lineage: "D-other"});
  DirectivesService.of().appendDirective(root, {text: "这是给另一条链的话", lineage: "D-mine"});

  withWorkerEnv(root, () => {
    const r = HookDispatchGateway.of().dispatch(hook, workerEvent(root), PORTS);
    assert.ok(!r.stdout || !r.stdout.includes("另一条链"), "带派生链的插话只归对应链");
  });
  assert.equal(DirectivesModel.of().listDirectives(root)[0].consumed, false);
});

test("非 worker 会话不领插话：没有 CAPITALIST_WORKER_ID 时 hook 照常放行", () => {
  const root = sandbox();
  seedDispatch(root);
  DirectivesService.of().appendDirective(root, {text: "给派单的话", shard: "a"});

  const saved = process.env.CAPITALIST_WORKER_ID;
  delete process.env.CAPITALIST_WORKER_ID;
  delete process.env.CAPITALIST_DISPATCH_ID;
  delete process.env.CAPITALIST_ROOT;
  try {
    const r = HookDispatchGateway.of().dispatch(hook, workerEvent(root), PORTS);
    assert.ok(!r.stdout || !r.stdout.includes("给派单的话"), "插话通道只对执行中的派单生效");
  } finally {
    if (saved !== undefined) process.env.CAPITALIST_WORKER_ID = saved;
  }
  assert.equal(DirectivesModel.of().listDirectives(root)[0].consumed, false, "未送达就保持未消费，留给下一次派单");
});

test("送达留痕写入记录：direct_deliver 事件带派单与进程归属", () => {
  const root = sandbox();
  seedDispatch(root);
  DirectivesService.of().appendDirective(root, {text: "追加内容", shard: "a"});

  withWorkerEnv(root, () => {
    HookDispatchGateway.of().dispatch(hook, workerEvent(root), PORTS);
  });
  const events = require("../dist/kernel/util/JsonFileUtils.js").JsonFileUtils.of().readJsonl(join(root, ".capitalist", "ledger", "events.jsonl"));
  const hit = events.filter((e) => String(e.event ?? e.kind) === "direct_deliver");
  assert.equal(hit.length, 1, "一次送达只记一条事件");
  assert.equal(hit[0].dispatch, "D-append1");
  assert.equal(hit[0].worker, "W-append");
  assert.ok(String(hit[0].text).includes("追加内容"));
});

test("未启动的派单：启动时领取并并入 action，consumed_via=launch", () => {
  const root = sandbox();
  seedDispatch(root, {status: "open"});
  DirectivesService.of().appendDirective(root, {text: "启动时一起带入", shard: "a"});

  const taken = DirectivesService.of().claimDirectives(root, {
    shard: "a",
    stage: "S0",
    dispatchId: "D-append1",
    lineage: "D-append1",
  });
  assert.equal(taken.length, 1);
  assert.equal(taken[0].consumed_via, "launch", "默认途径记为 launch（随派单启动带入）");

  const spliced = DirectivesModel.of().spliceDirectives("改 A", taken);
  assert.ok(spliced.includes("【用户插话，只对本次派单生效】"), "并入 action 时带插话标记");
  assert.ok(spliced.includes("启动时一起带入"));
});

test("派单卡展示正文剥离插话段，但保留后续系统追加段", () => {
  const directive = {id: "3-S2W-1797330438122", text: "删除刚创建的临时目录"};
  const spliced = DirectivesModel.of().spliceDirectives("原派单正文", [directive]);
  const stored = `${spliced}\n\n【项目记忆（用户习惯、运行环境与项目卡点，按约束执行）】\n- 只删除自己创建的目录。`;

  assert.equal(
    DirectivesModel.of().displayAction(stored),
    "原派单正文\n\n【项目记忆（用户习惯、运行环境与项目卡点，按约束执行）】\n- 只删除自己创建的目录。",
  );
  assert.equal(
    DirectivesModel.of().displayAction("原派单正文\n\n【用户插话 · 只对本次派单生效】\n- 旧版本插话"),
    "原派单正文",
    "旧版本间隔号标题也应剥离",
  );
});

test("看板会话流可查：送达答复与消息状态区分两种生效方式", () => {
  const root = sandbox();
  seedDispatch(root);
  DirectivesService.of().appendDirective(root, {text: "追加内容", shard: "a"});

  withWorkerEnv(root, () => {
    HookDispatchGateway.of().dispatch(hook, workerEvent(root), PORTS);
  });
  /* 任务编号由后端分配（/api/threads 做这件事）；本测试直接建表，验证卡片据此取号。 */
  ThreadNoService.of().assignThreadNos(root, ["a"]);

  const {messages} = MessageStreamService.of().messages(root, "shard:a", "a", {limit: 400});
  /* 送达不再单列一条记录：同一段原文出现两处会让人误以为监工参与过对话，改由插话卡片的状态行表达。 */
  assert.equal(messages.find((m) => m.event === "direct_deliver"), undefined, "送达不单列记录");

  const say = messages.find((m) => m.kind === "say" && String(m.text).includes("追加内容"));
  assert.ok(say, "用户消息也出现在会话流中");
  assert.equal(say.status, "已送达执行中的进程 | 待完结", "已送达但尚未给出结论时，状态应明确说明");
  assert.equal(say.no, "01", "追加卡片显示目标派单号");
  assert.ok(!String(say.status).includes("D-append1"), "状态里不出现内部派单标识");
});

test("看板会话流：未消费的追加内容显示去向，不写成无限期等待", () => {
  const root = sandbox();
  seedDispatch(root, {status: "open"});
  DirectivesService.of().appendDirective(root, {text: "还没生效的话", shard: "a"});
  LedgerModel.of().recordEvent(root, "direct_inject", {shard: "a", text: "还没生效的话"});

  const {messages} = MessageStreamService.of().messages(root, "shard:a", "a", {limit: 400});
  const say = messages.find((m) => m.kind === "say" && String(m.text).includes("还没生效的话"));
  assert.ok(say, "未生效的插话也显示（用于说明“用户曾提出”，而非作为待办清单）");
  assert.equal(say.status, "已登记，随所属派单带入");
  assert.equal(say.no, undefined, "未消费的追加尚未并入任何派单，不得显示派单号");
  assert.ok(!String(say.status).includes("等下一次派单"), "目标派单运行中或即将启动时，不得显示无限期等待");
});

test("滞留追加补投递：目标派单已终结时改为 open，并在下一轮调度携带追加内容重新拉起", () => {
  const root = sandbox();
  seedDispatch(root, {status: "failed", done_at: new Date().toISOString()});
  DirectivesService.of().appendDirective(root, {
    text: "结束之后才补的这句也要执行",
    shard: "a",
    target: "D-append1",
    lineage: "D-append1",
  });

  const reopened = RetryService.of().drainSettledDirectives(root);
  assert.equal(reopened.length, 1, "已终结的派单须重开新派单，才有进程执行追加内容");
  const newId = reopened[0];
  assert.notEqual(newId, "D-append1", "重开会生成新派单，不沿用旧编号");
  const row = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === newId);
  assert.equal(row.status, "open", "新派单应能被下一轮调度领取");
  assert.equal(row.lineage, "D-append1", "派生链须继承原派单，否则无法领取追加内容");
  assert.equal(row.done_at, undefined, "新派单不能带旧的完成时间");
  const old = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === "D-append1");
  assert.equal(old.status, "failed", "原派单保持终态，历史可查");
  assert.equal(DirectivesModel.of().listDirectives(root)[0].consumed, false, "重开不等于已消费，启动时才并入");

  /* 仍进行中的单不动：运行中由 hook 下一个动作间隙送达。 */
  seedDispatch(root, {id: "D-run", lineage: "D-run", status: "claimed"});
  DirectivesService.of().appendDirective(root, {
    text: "运行中的单不要翻",
    shard: "a",
    target: "D-run",
    lineage: "D-run"
  });
  assert.deepEqual(RetryService.of().drainSettledDirectives(root), [], "进行中的派单不应改回 open");
});

test("追加目标派单已取消：不恢复，追加标记为未投递", () => {
  const root = sandbox();
  seedDispatch(root, {status: "superseded"});
  DirectivesService.of().appendDirective(root, {
    text: "被接替之后才补的这句",
    shard: "a",
    target: "D-append1",
    lineage: "D-append1",
  });

  assert.deepEqual(RetryService.of().drainSettledDirectives(root), [], "终态派单不应改回 open");
  const row = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === "D-append1");
  assert.equal(row.status, "canceled", "旧记录的 superseded 按取消处理，不再每轮复活");

  const d = DirectivesModel.of().listDirectives(root)[0];
  assert.equal(d.consumed, true, "无法投递的追加须标记，否则每轮都会重复尝试");
  assert.equal(d.consumed_via, "dropped", "去向应可区别于并入派单");
  assert.ok(String(d.dropped_reason).includes("已终结"), "原因中应写明目标派单已终结");

  assert.deepEqual(RetryService.of().drainSettledDirectives(root), [], "已标记的追加不进入复活流程");
});

test("用户取消的派单不会被追加重新启动", () => {
  /* 用户取消即为终态：补投递仅针对失败派单，不得把已取消的派单重新拉回队列。 */
  const root = sandbox();
  seedDispatch(root, {status: "canceled", done_at: new Date().toISOString()});
  DirectivesService.of().appendDirective(root, {
    text: "结束之后再补一句",
    shard: "a",
    target: "D-append1",
    lineage: "D-append1",
  });

  assert.deepEqual(RetryService.of().drainSettledDirectives(root), []);
  const row = DispatchReadsModel.of().readDispatches(root).find((d) => d.id === "D-append1");
  assert.equal(row.status, "canceled", "已取消的派单必须保持取消状态");
});

test("同一次追加只生成一张卡片：directive_amended 与插话记录同文时不重复下发", () => {
  const root = sandbox();
  seedDispatch(root);
  const text = "把 tooltip 里重复元素自身文字的那些提示删掉，逐处判定而不是一把删光";
  DirectivesService.of().appendDirective(root, {
    text,
    shard: "a",
    target: "D-append1",
    lineage: "D-append1",
    via: "capitalist",
    /* 追加发送给工作进程：气泡正文携带转告前缀，去重不能仅比对字面。 */
    audience: "worker",
    action: "amend",
  });
  LedgerModel.of().recordEvent(root, "directive_amended", {
    dispatch: "D-append1",
    stage: "S0",
    shard: "a",
    status: "claimed",
    text,
  });

  const {messages} = MessageStreamService.of().messages(root, "shard:a", "a", {limit: 400});
  const hits = messages.filter((m) =>
    String(m.text ?? "").replace(/\s+/g, "").includes(text.replace(/\s+/g, "")),
  );
  assert.equal(hits.length, 1, `同一次追加应仅保留一张卡片，实际 ${hits.length} 条：${hits.map((h) => h.kind).join(" / ")}`);
  assert.equal(hits[0].kind, "say", "保留消息卡片，丢弃带“追加内容”标签的原始记录");
});

test("短追加同样仅保留一张卡片：去重按记录匹配键，不受正文长度影响", () => {
  const root = sandbox();
  seedDispatch(root);
  /* 正文短于正文比对下限：旧实现按字面去重会遗漏该记录，只能依靠目标派单和批次键匹配。 */
  const text = "改成中文";
  DirectivesService.of().appendDirective(root, {
    text,
    shard: "a",
    target: "D-append1",
    lineage: "D-append1",
    via: "capitalist",
    audience: "worker",
    action: "amend",
  });
  LedgerModel.of().recordEvent(root, "directive_amended", {
    dispatch: "D-append1",
    stage: "S0",
    shard: "a",
    status: "claimed",
    text,
  });

  const {messages} = MessageStreamService.of().messages(root, "shard:a", "a", {limit: 400});
  const hits = messages.filter((m) => String(m.text ?? "").includes(text));
  assert.equal(hits.length, 1, `短追加也应仅保留一张卡片，实际 ${hits.length} 条：${hits.map((h) => h.kind).join(" / ")}`);
  assert.equal(hits[0].kind, "say", "保留的是插话气泡");
});

async function runSupervisorDirectives(root) {
  await __testing.applySupervisorDirectives({
    root,
    policy: {data: {}},
    state: TaskStateModel.of().load(root),
    wopts: {},
    concurrency: null,
    out: () => {
    },
  });
}

test("合并答复显示并入的任务编号：卡片与结果说明都不出现内部派单 id", async () => {
  const root = sandbox();
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-merge",
    at: new Date().toISOString(),
    stage: "S0",
    shard: "a",
    action: "改 A",
    title: "再加一条同类要求",
    status: "open",
    lineage: "D-merge",
    source: "adhoc",
    attempt: 1,
    tags: ["ui"],
  });
  ThreadNoService.of().assignThreadNos(root, ["a"]);

  DirectService.of().appendSupervisorDirective(root, {action: "dispatch", arg: "[ui] 再加一条同类要求"});
  await runSupervisorDirectives(root);

  const rec = DirectService.of().listSupervisorDirectives(root)[0];
  assert.equal(rec.result?.ok, true, "合并成功");
  assert.equal(rec.result?.dispatch, "D-merge", "结果里写入目标派单（答复据此查号）");
  assert.ok(String(rec.result?.detail).includes("并入派单 #01（"), `答复应写明并入哪个派单：${rec.result?.detail}`);
  assert.ok(!String(rec.result?.detail).includes("D-merge"), "答复不显示内部派单标识");

  const log = SupervisorLogService.of().buildSupervisorLog(root, {hours: 0});
  const card = log.messages.find((m) => m.link === rec.id);
  assert.ok(card, "调度指令的答复位于监工流中");
  assert.equal(card.no, "01", "合并答复卡片带目标派单号（与任务列表同源）");
});

test("历史合并答复按卡片说明回填编号：未查到归属时不显示编号，也不作推测", () => {
  const root = sandbox();
  DispatchWriteModel.of().appendDispatch(root, {
    id: "D-old",
    at: new Date().toISOString(),
    stage: "S0",
    shard: "a",
    action: "老单",
    status: "open",
    lineage: "D-old",
    source: "adhoc",
    attempt: 1,
  });
  ThreadNoService.of().assignThreadNos(root, ["a"]);

  const a = DirectService.of().appendSupervisorDirective(root, {action: "dispatch", arg: "[ui] 并进老单"});
  DirectService.of().markSupervisorDirective(root, a.rec.id, {
    ok: true,
    reason: "",
    detail: "同类任务已在执行：本条并入派单 D-old（批次 ui，累计 10 字），不新建进程",
  });
  /* 编号表中未找到的派单不写编号，也不根据时间或队列顺序推断其归属。 */
  const b = DirectService.of().appendSupervisorDirective(root, {action: "dispatch", arg: "[ui] 并进未知单"});
  DirectService.of().markSupervisorDirective(root, b.rec.id, {
    ok: true,
    reason: "",
    detail: "同类任务已在执行：本条并入派单 D-missing（批次 ui，累计 10 字），不新建进程",
  });

  const log = SupervisorLogService.of().buildSupervisorLog(root, {hours: 0});
  const old = log.messages.find((m) => m.link === a.rec.id);
  const missing = log.messages.find((m) => m.link === b.rec.id);
  assert.equal(old?.no, "01", "可查到归属的历史答复按同一规则回填派单号");
  assert.equal(missing?.no, undefined, "未找到归属则不显示派单号");
});

test("追加被启动带入时，卡片状态写“已并入派单 #号”而不是只写并入", () => {
  const root = sandbox();
  seedDispatch(root, {status: "open"});
  ThreadNoService.of().assignThreadNos(root, ["a"]);
  DirectivesService.of().appendDirective(root, {text: "启动时一起带入的话", shard: "a"});
  DirectivesService.of().claimDirectives(root, {
    shard: "a",
    stage: "S0",
    dispatchId: "D-append1",
    lineage: "D-append1",
  });

  const {messages} = MessageStreamService.of().messages(root, "shard:a", "a", {limit: 400});
  const say = messages.find((m) => m.kind === "say" && String(m.text).includes("启动时一起带入的话"));
  assert.equal(say.status, "已并入派单 | 待完结");
  assert.equal(say.no, "01", "已并入时要显示目标派单号");

  /* 回报结论后，同一卡片须更新为“已执行”，便于用户确认改动是否生效。 */
  const rec = DirectivesModel.of().listDirectives(root).find((x) => String(x.text).includes("启动时一起带入的话"));
  DirectivesService.of().markDirectiveOutcome(root, DirectiveRefRules.of().directiveRef(rec), "done", {
    by: "D-append1",
    note: "改了 styles.css"
  });
  CacheService.of().invalidateBoardCaches(); // 看板读有 800ms TTL 缓存，写动作后统一失效；测试里手动触发同一入口
  const after = MessageStreamService.of().messages(root, "shard:a", "a", {limit: 400});
  const say2 = after.messages.find((m) => m.kind === "say" && String(m.text).includes("启动时一起带入的话"));
  assert.equal(say2.status, "已并入派单 | 已执行");
});

test("没有所属派单的追加：不显示派单号，不推测", () => {
  const root = sandbox();
  seedDispatch(root, {status: "claimed", lineage: "D-other"});
  ThreadNoService.of().assignThreadNos(root, ["a"]);
  /* 该消息落在 s0/a 线程上，但没有任何派单领取该消息。 */
  DirectivesService.of().appendDirective(root, {text: "还没有归属的话", shard: "a"});

  const {messages} = MessageStreamService.of().messages(root, "shard:a", "a", {limit: 400});
  const say = messages.find((m) => m.kind === "say" && String(m.text).includes("还没有归属的话"));
  assert.ok(say, "已发送的插话照常显示");
  assert.equal(say.no, undefined, "未消费 / 无归属时不显示派单号");
});
