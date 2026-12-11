/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 要求归属：新建单不得被折算成对已有单的追加。
 *
 * 固定以下五处行为：
 *   1. 监工全局对话里的新建单保持 dispatch，树字段原样下发，落在新任务号上。
 *   2. 线程内说“另开一单 / 新派一个单 / 追加派单 / 补一张”同样新建。
 *   3. 线程内明确的补充要求仍归到原单（amend），且不再附带一条重开。
 *   4. 一条要求只产生一条动作：线程内补充不额外下发 redo。
 *   5. 全局对话里写了编号的 amend 保持追加，编号留给执行层定位；无编号无清单才按新建处理。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {TasksModel} = require("../dist/model/record/TasksModel.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const {TurnDispatchService} = require("../dist/service/board/chat/TurnDispatchService.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-thread-action-"));
  RootInitModel.of().createTaskRoot({target: "派单归属测试", policySpec: "minimal", root: base});
  return base;
}

function seedDispatch(root, extra) {
  DispatchWriteModel.of().appendDispatch(root, {
    at: new Date().toISOString(),
    stage: "S0",
    action: "父单",
    status: "claimed",
    ...extra,
  });
}

async function runDirectives(root) {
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

const base = {
  text: "",
  talkTarget: "",
  talkNo: "",
  action: "dispatch",
  arg: "做一件新事",
  status: "done",
};

test("全局对话：新建派单保持 dispatch，不改动作与正文", () => {
  const r = TurnDispatchService.of().resolveThreadAction({
    ...base,
    text: "把列表页的排序改成按时间倒序",
    structural: true,
  });
  assert.strictEqual(r.action, "dispatch");
  assert.strictEqual(r.arg, "做一件新事");
  assert.ok(!("reopenFirst" in r), "不再产出 reopenFirst，避免重开与追加两条动作");
});

test("会话内：明确说另开一张派单时新建", () => {
  for (const text of ["另开一单处理导出", "新派一个单看日志", "追加派单：把缓存清掉", "再补一张单做回归"]) {
    const r = TurnDispatchService.of().resolveThreadAction({
      ...base,
      text,
      talkTarget: "17-1",
      talkNo: "17",
      status: "done"
    });
    assert.strictEqual(r.action, "dispatch", `“${text}”应按新建处理`);
    assert.strictEqual(r.arg, "做一件新事");
  }
});

test("会话内：带树字段的要求按新建处理，不折算追加", () => {
  const r = TurnDispatchService.of().resolveThreadAction({
    ...base,
    text: "补充一下这个小问题",
    talkTarget: "17-1",
    talkNo: "17",
    structural: true,
  });
  assert.strictEqual(r.action, "dispatch", "带 PARENT / GROUP / ACCEPTANCE 的要求折算会丢字段");
});

test("会话内：明确的补充要求归到原派单", () => {
  for (const text of ["补充一下：按钮改小一点", "这里改成蓝色", "更正：验收标准是两条都要过"]) {
    const r = TurnDispatchService.of().resolveThreadAction({
      ...base,
      text,
      talkTarget: "17-1",
      talkNo: "17",
      status: "done"
    });
    assert.strictEqual(r.action, "amend", `“${text}”应归到原派单`);
    assert.match(String(r.arg), /^#17 /);
    assert.ok(!("reopenFirst" in r), "折算后不再额外下发重开");
  }
});

test("会话内：无法判定时按新建处理，不推测为追加", () => {
  const r = TurnDispatchService.of().resolveThreadAction({
    ...base,
    text: "加一个按钮",
    talkTarget: "17-1",
    talkNo: "17"
  });
  assert.strictEqual(r.action, "dispatch");
});

test("全局对话：amend 写了编号就保持追加，正文编号不被移除", () => {
  const r = TurnDispatchService.of().resolveThreadAction({
    ...base,
    action: "amend",
    arg: "#29 把导出改成异步",
    text: "把导出改成异步",
  });
  assert.strictEqual(r.action, "amend", "编号是模型点名的目标派单，执行层按编号定位，不得折成新建");
  assert.strictEqual(r.arg, "#29 把导出改成异步", "编号要留给执行层定位，不得移除");
});

test("全局对话：amend 既无编号又无清单时按新建处理", () => {
  const r = TurnDispatchService.of().resolveThreadAction({
    ...base,
    action: "amend",
    arg: "把导出改成异步",
    text: "把导出改成异步",
  });
  assert.strictEqual(r.action, "dispatch", "判不出追加对象时按新建处理");
});

test("全局对话：用户点名某张单并要求补充时才 amend", () => {
  const r = TurnDispatchService.of().resolveThreadAction({
    ...base,
    action: "amend",
    arg: "#29 把导出改成异步",
    text: "#29 补充：把导出改成异步",
  });
  assert.strictEqual(r.action, "amend");
});

test("带 PARENT / GROUP / ACCEPTANCE 的新建派单落在新任务号且不提前启动", async () => {
  const root = sandbox();
  try {
    /* 父单占用第一个任务号（#1），后续新建应从 #2 起。 */
    const parentId = DispatchReadsModel.of().newDispatchId(root);
    seedDispatch(root, {id: parentId, shard: "a", lineage: parentId});
    const w = DirectService.of().appendSupervisorDirective(root, {
      action: "dispatch",
      arg: "把列表页的排序改成按时间倒序",
      title: "列表页排序",
      acceptance: "打开列表页，最新记录排在最前",
      parent: "#1",
      parent_reason: "等数据迁移完成后才能改排序字段",
      group: "new 列表改造",
      msg_id: "65-U2S-1795613055066",
      via: "capitalist",
    });
    assert.ok(w.ok);

    await runDirectives(root);

    const rows = DispatchReadsModel.of().readDispatches(root);
    const child = rows.find((d) => d.id !== parentId && String(d.action ?? "").includes("按时间倒序"));
    assert.ok(child, "应新建一张派单");
    assert.notStrictEqual(String(child.id), parentId, "不得落到父派单或已完成的派单上");
    assert.strictEqual(TasksModel.of().taskNoOfDispatchId(String(child.id)), 2, "应落在新任务号 #2");
    assert.strictEqual(String(child.parent), parentId, "父节点必须保留");
    assert.match(String(child.acceptance ?? ""), /最新记录排在最前/, "验收判据必须保留");
    assert.ok(String(child.group ?? ""), "分组必须保留");
    assert.strictEqual(String(child.status), "open", "有父节点时不得提前启动");
    assert.strictEqual(WorkersModel.of().listWorkers(root).length, 0, "只应用指令，不应拉起进程");

    const directs = DirectService.of().listSupervisorDirectives(root).filter((d) => d.msg_id === "65-U2S-1795613055066");
    assert.strictEqual(directs.length, 1, "一条要求只下发一条动作");
    assert.strictEqual(String(directs[0].action), "dispatch");
  } finally {
    /* 临时目录随进程结束回收，不在此清理，避免删除 shim 干扰。 */
  }
});

test("会话内补充已结束的派单：只下发 amend 一条动作，不额外重开", async () => {
  const root = sandbox();
  try {
    const srcId = DispatchReadsModel.of().newDispatchId(root);
    seedDispatch(root, {id: srcId, shard: "a", lineage: srcId, status: "done"});
    const w = DirectService.of().appendSupervisorDirective(root, {
      action: "amend",
      arg: "#1 补充：按钮改小一点",
      target: srcId,
      msg_id: "65-U2S-1795613055067",
      via: "capitalist",
    });
    assert.ok(w.ok);

    await runDirectives(root);

    const directs = DirectService.of().listSupervisorDirectives(root).filter((d) => d.msg_id === "65-U2S-1795613055067");
    assert.strictEqual(directs.length, 1, "一条要求只下发一条动作");
    assert.strictEqual(String(directs[0].action), "amend", "不得同时再下发 redo");
    assert.ok(
      !DirectService.of().listSupervisorDirectives(root).some((d) => String(d.action) === "redo"),
      "会话内补充不应产生重开动作",
    );

    const rows = DispatchReadsModel.of().readDispatches(root);
    const fresh = rows.filter((d) => d.id !== srcId);
    assert.strictEqual(fresh.length, 1, "已结束的派单只新建一张派单承接追加，不是两张");
    assert.strictEqual(String(fresh[0].status), "open", "新派单等待调度，不在应用指令时直接启动");
  } finally {
    /* 临时目录随进程结束回收。 */
  }
});

test("会话内：用户点名当前任务号即归到原派单，不靠补充词", () => {
  const r = TurnDispatchService.of().resolveThreadAction({
    ...base,
    text: "改一下 #17 的间距",
    talkTarget: "17-1",
    talkNo: "17"
  });
  assert.strictEqual(r.action, "amend");
  assert.match(String(r.arg), /^#17 /);
});

test("会话内：指代当前派单的说法作为辅助信号", () => {
  const r = TurnDispatchService.of().resolveThreadAction({
    ...base,
    text: "这个按钮再小两像素",
    talkTarget: "17-1",
    talkNo: "17"
  });
  assert.strictEqual(r.action, "amend");
});

test("会话内：词表比对忽略空白", () => {
  const r = TurnDispatchService.of().resolveThreadAction({
    ...base,
    text: "补 充一下：标题换成两行",
    talkTarget: "17-1",
    talkNo: "17"
  });
  assert.strictEqual(r.action, "amend");
});
