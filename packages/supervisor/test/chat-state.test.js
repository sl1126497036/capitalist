/**
 * 状态条判定 lib/chatState.js：红灯优先、重载文案、等待回执、正常退出与异常、结束态与介入词。
 */

const test = require("node:test");
const assert = require("node:assert");

const {lib, close} = require("./web-lib.cjs");

let state;
let doing;
test.before(async () => {
  state = await lib("/src/lib/chatState.js");
  doing = await lib("/src/lib/doing.js");
});
test.after(close);

/** 文案函数原样返回，断言直接比对中文词条；替换占位符只做最简单的插值。 */
const tr = (s, vars) => String(s).replace(/\{(\w+)\}/g, (_, k) => String(vars?.[k] ?? ""));

function ctx(over = {}) {
  return {
    live: {text: "", tone: "", final: false},
    supervisor: false,
    capActivity: null,
    sending: false,
    root: "/repo",
    pendingTasks: false,
    thread: null,
    typing: false,
    talkBusy: new Set(),
    sel: "19-P3",
    activity: "",
    diedText: "",
    tr,
    ...over,
  };
}

test("① bad 优先于一切", () => {
  const row = state.stateRowBase(ctx({live: {text: "上传失败", tone: "bad", final: false}}));
  assert.deepEqual(row, {text: "上传失败", bad: true, warn: false, dots: false});
});

test("② compacting 显示重载文案", () => {
  const row = state.stateRowBase(ctx({supervisor: true, capActivity: {kind: "compacting"}}));
  assert.equal(row.warn, true);
  assert.equal(row.dots, true);
  assert.ok(row.text.length > 0);
});

test("③ 监工 sending 且无过程文案时给“已发出，等待模型回复”", () => {
  const row = state.stateRowBase(ctx({supervisor: true, sending: true}));
  assert.equal(row.text, "已发出，等待模型回复");
  assert.equal(row.run, true);
});

test("④ failed / orphan 的 exit 0 类末行按 warn 处理而非 bad", () => {
  const normal = state.stateRowBase(
    ctx({thread: {status: "failed"}, diedText: "supervisor:exit0 已收工"}),
  );
  assert.equal(normal.warn, true);
  assert.equal(normal.bad, false);
  const bad = state.stateRowBase(ctx({thread: {status: "orphan"}, diedText: "Segmentation fault"}));
  assert.equal(bad.bad, true);
  assert.equal(bad.text, "进程异常");
});

test("⑤ queued 不占状态条", () => {
  assert.equal(state.stateRowBase(ctx({thread: {status: "queued"}})), null);
  /* 监工未选任务根时同样没有状态行。 */
  assert.equal(state.stateRowBase(ctx({supervisor: true, root: ""})), null);
});

test("⑥ 已完成会话等待回复时显示生成中，回复落地后回到结局", () => {
  /* 结束码来自派单记录的 `end`；只给 `status` 会绕开这条分支，测不出真实数据下的行为。 */
  const thread = {status: "exited", end: "done"};
  const busy = state.stateRowBase(ctx({thread, talkBusy: new Set(["19-P3"])}));
  assert.equal(busy.text, "正在生成回复");
  assert.equal(busy.run, true);
  const idle = state.stateRowBase(ctx({thread}));
  assert.equal(idle.text, "已完成");
  assert.equal(idle.run, undefined);
});

test("⑦ 介入状态词覆盖标签与正文", () => {
  const base = state.stateRowBase(
    ctx({supervisor: true, live: {text: "思考中 · 读代码", tone: "", final: false}}),
  );
  const tagged = state.stateRow(base, "", "思考中");
  assert.equal(tagged.tag, "思考中");
  assert.equal(tagged.text, "");
  const acting = state.stateRow(base, "介入中", "思考中");
  assert.equal(acting.tag, "");
  assert.equal(acting.text, "介入中");
  /* 介入是“监工已接手”，不再带异常或警告色。 */
  assert.equal(acting.bad, false);
  assert.equal(acting.warn, false);
});

test("⑧ 介入状态词压过结束码，无基行时也显示", () => {
  /* 在已结束的派单上点开介入：气泡不能再报“异常”，否则无法判断消息是否已被接手。 */
  const ended = state.stateRowBase(ctx({thread: {status: "exited", end: "failed", end_reason: "登录状态无效"}}));
  assert.equal(ended.text, "异常（登录状态无效）");
  assert.equal(state.stateRow(ended, "介入中").text, "介入中");
  /* 排队单本来没有状态条，介入期间要补一行出来。 */
  assert.equal(state.stateRowBase(ctx({thread: {status: "queued"}})), null);
  const queued = state.stateRow(null, "已介入");
  assert.equal(queued.text, "已介入");
  assert.equal(queued.run, true);
});

test("⑨ 监工状态条报具体动作，只有空闲才回落“监管中”", () => {
  /* 有具体动作时按动作出词，不因为有未完成任务就笼统写成“监管中”。 */
  for (const kind of ["analyze", "dispatch", "scheduling", "reply", "review", "summary"]) {
    const row = state.stateRowBase(ctx({supervisor: true, capActivity: {kind}, pendingTasks: true}));
    assert.equal(row.text, doing.supervisorActivityText({kind}), `${kind} 应按类别出词`);
    assert.equal(row.dots, true);
  }

  /* 收尾复核发生在任务清空之后：不能因为没有未完成任务就不显示。 */
  const reviewing = state.stateRowBase(
    ctx({supervisor: true, capActivity: {kind: "review", action: "review"}, pendingTasks: false}),
  );
  assert.equal(reviewing.text, doing.supervisorActivityText({kind: "review"}));
  assert.equal(reviewing.dots, true);

  /* 空闲且有未完成任务：状态条报“监管中”，表示监工在线、手上有活。 */
  const idle = state.stateRowBase(
    ctx({supervisor: true, capActivity: {kind: "idle", action: ""}, pendingTasks: true}),
  );
  assert.equal(idle.text, "监管中");
  assert.equal(idle.run, true);

  /* 空闲且没有未完成任务：不占位。 */
  assert.equal(
    state.stateRowBase(ctx({supervisor: true, capActivity: {kind: "idle", action: ""}, pendingTasks: false})),
    null,
  );
});

test("⑩ 已完成会话续接期间显示过程文案，不回落到结局词", () => {
  const row = state.stateRowBase(ctx({
    thread: {status: "exited", end: "done"},
    live: {text: "正在续接会话", tone: "", final: false},
    talkBusy: new Set(["19-P3"]),
  }));
  assert.equal(row.text, "正在续接会话");
  assert.equal(row.run, undefined);
});

test("⑪ 答复判定期间与左栏一致显示正在续接，不回落成暂停中", () => {
  const row = state.stateRowBase(ctx({
    thread: {status: "paused", ask_state: "answering"},
  }));
  assert.equal(row.text, "正在续接");
  assert.equal(row.run, true);
  assert.equal(row.dots, true);
  assert.equal(row.warn, false);

  const stalePauseTip = state.stateRowBase(ctx({
    thread: {status: "paused", ask_state: "answering"},
    live: {text: "暂停中", tone: "warn", final: false},
  }));
  assert.equal(stalePauseTip.text, "正在续接");
});

test("⑫ 普通手动暂停仍显示暂停中", () => {
  const row = state.stateRowBase(ctx({thread: {status: "paused"}}));
  assert.equal(row.text, "暂停中");
  assert.equal(row.warn, true);
});

test("⑬ 监工判定该派单时显示实时过程气泡，压过静态“待裁决”", () => {
  const judging = {status: "reported", end: "judging", dispatch: "D-1"};
  const live = state.stateRowBase(ctx({
    thread: {
      ...judging,
      judge: {label: "正在执行核查命令", detail: "git status --short", at: "2026-12-21T00:00:00Z"},
    },
  }));
  assert.equal(live.text, "正在执行核查命令：git status --short");
  assert.equal(live.dots, true);
  assert.equal(live.run, true);
  // 判定结束、judge 字段撤下后回到静态结局词。
  const still = state.stateRowBase(ctx({thread: judging}));
  assert.equal(still.text, "待裁决");
  assert.equal(still.dots, false);
});

test("⑭ 监工状态行优先展示判定细节，idle 推断下也不丢", () => {
  const detailed = state.stateRowBase(ctx({
    supervisor: true,
    capActivity: {kind: "analyze", action: "triage", detail: "正在检索代码与记录：retryService.ts"},
  }));
  assert.equal(detailed.text, "正在检索代码与记录：retryService.ts");
  assert.equal(detailed.dots, true);
  const idleWithDetail = state.stateRowBase(ctx({
    supervisor: true,
    capActivity: {kind: "idle", action: "", detail: "正在思考：核对上一轮卡点"},
    pendingTasks: true,
  }));
  assert.equal(idleWithDetail.text, "正在思考：核对上一轮卡点");
});

test("⑮ 介入气泡仅在显式 actDots 时跳动，默认保持静态", () => {
  const base = state.stateRowBase(ctx({supervisor: true, pendingTasks: true}));
  const staticAct = state.stateRow(base, "介入中", "思考中");
  assert.equal(staticAct.dots, false);
  const movingAct = state.stateRow(base, "介入中", "思考中", true);
  assert.equal(movingAct.text, "介入中");
  assert.equal(movingAct.dots, true);
  // 无基行的补显路径同样受第四参控制。
  assert.equal(state.stateRow(null, "介入中", "思考中", true).dots, true);
  assert.equal(state.stateRow(null, "已介入").dots, false);
});
