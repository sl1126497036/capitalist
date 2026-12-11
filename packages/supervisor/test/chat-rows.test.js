/**
 * 行投影 lib/chatRows.js：工具调用不占行、首条标记、分侧分界、气泡朝向与 Markdown 开关。
 */

const test = require("node:test");
const assert = require("node:assert");

const {lib, close} = require("./web-lib.cjs");

let rows;
test.before(async () => {
  rows = await lib("/src/lib/chatRows.js");
});
test.after(close);

const v = (c, ref) => ({c, ref: ref || c, text: c, m: {}});

test("① 工具行已是独立消息，seq 原样保留", () => {
  const seq = rows.seqOf([v("worker", "a"), v("tool", "b"), v("sys", "c")]);
  assert.deepEqual(
    seq.map((x) => x.ref),
    ["a", "b", "c"],
  );
});

test("② first 只在相邻两条同侧时为 false", () => {
  const out = rows.rowsOf([v("worker", "a"), v("worker", "b"), v("user", "c"), v("worker", "d")], {
    workerWord: "工作进程",
    capitalWord: "监工",
  });
  assert.deepEqual(
    out.map((x) => x.first),
    [true, false, true, true],
  );
  /* 相邻同类气泡连续时标记分组，其余不分组。 */
  assert.deepEqual(
    out.map((x) => x.grp),
    [false, true, false, false],
  );
});

test("③ seam 在换侧时出现，本人一侧不留标签", () => {
  /* 本人一侧没有称呼可用，换到 me 时不出分界；回到监工时照常标出。 */
  const out = rows.rowsOf([v("worker", "a"), v("user", "b"), v("supervisorsay", "c")], {
    workerWord: "工作进程",
    capitalWord: "监工",
  });
  assert.deepEqual(
    out.map((x) => x.seam),
    ["", "", "监工"],
  );
  const two = rows.rowsOf([v("worker", "a"), v("supervisorsay", "b")], {
    workerWord: "工作进程",
    capitalWord: "监工",
  });
  assert.equal(two[1].seam, "监工");
  const back = rows.rowsOf([v("supervisorsay", "a"), v("think", "b")], {
    workerWord: "工作进程",
    capitalWord: "监工",
  });
  assert.equal(back[1].seam, "工作进程");
});

test("④ bubblePlacement 对 user / human 返回 end", () => {
  assert.equal(rows.bubblePlacement("user"), "end");
  assert.equal(rows.bubblePlacement("human"), "end");
  assert.equal(rows.bubblePlacement("supervisorsay"), "start");
  assert.equal(rows.bubblePlacement("worker"), "start");
});

test("⑤ mdOf 对 engine / tool 返回 false", () => {
  assert.equal(rows.mdOf({c: "engine"}), false);
  assert.equal(rows.mdOf({c: "tool"}), false);
  assert.equal(rows.mdOf({c: "worker"}), true);
  assert.equal(rows.mdOf(null), false);
});

test("折叠判定：思考块默认收起，申报与答复整篇显示", () => {
  assert.equal(rows.foldedOf({c: "think", ref: "a", full: false}, {}), true);
  assert.equal(rows.foldedOf({c: "think", ref: "a", full: false}, {a: true}), false);
  assert.equal(rows.foldedOf({c: "think", ref: "a", full: true}, {}), false);
  assert.equal(rows.foldedOf(null, {}), false);
});

test("⑥ 回报没有方向段：来自工作进程，归入工作进程一侧", () => {
  const rep = {
    c: "worker",
    ref: "r1",
    m: {id: "view-abc", role: "worker", kind: "verdict", event: "dispatch_reported"}
  };
  assert.equal(rows.sideOfMsg(rep), "worker", "不按类别兜底成监工一侧");
  const sup = {c: "sys", ref: "r2", m: {id: "view-def", role: "supervisor", kind: "verdict", event: "worker_start"}};
  assert.equal(rows.sideOfMsg(sup), "capitalist", "监工自己的裁决仍在监工一侧");
});

test("⑧ 最新一条正文才是打字目标，工具与思考让位", () => {
  const seq = [
    {c: "worker", ref: "w", text: "工作进程的话", m: {}},
    {c: "tool", ref: "t", text: "工具", m: {}},
    {c: "think", ref: "k", text: "思考", m: {}}
  ];
  assert.strictEqual(rows.typeTextRow(seq)?.ref, "w");
  // 逐段输出是工作进程说出来的正文，位于末尾时接住逐字。
  const out = {c: "worker", ref: "p", proc: true, text: "逐段输出", m: {}};
  assert.strictEqual(rows.typeTextRow([...seq, out])?.ref, "p");
});

test("⑨ 监工说的话都算正文：答复、裁决、受理提示与派单", () => {
  const say = {c: "supervisorsay", ref: "s", text: "监工对用户说的话", m: {kind: "say"}};
  const verdict = {c: "supervisorcmd", ref: "vd", text: "裁决", m: {kind: "verdict"}};
  const triage = {c: "supervisorcmd", ref: "tr", text: "回执", m: {event: "mq_triage"}};
  const dispatch = {c: "supervisorcmd", ref: "dp", text: "派单全文", m: {kind: "dispatch"}};
  assert.strictEqual(rows.typeTextRow([say])?.ref, "s");
  assert.strictEqual(rows.typeTextRow([say, verdict])?.ref, "vd");
  assert.strictEqual(rows.typeTextRow([verdict, triage])?.ref, "tr");
  assert.strictEqual(rows.typeTextRow([dispatch])?.ref, "dp", "派单也是监工说的话");
});

test("⑩ 末尾是本人发言、状态或申报卡时不回头补打上一条", () => {
  const worker = {c: "worker", ref: "w", text: "上一条正文", m: {}};
  assert.strictEqual(rows.typeTextRow([worker, {c: "user", ref: "u", text: "我说的", m: {}}]), null);
  assert.strictEqual(rows.typeTextRow([worker, {c: "sys", ref: "y", text: "状态", m: {}}]), null);
  assert.strictEqual(rows.typeTextRow([worker, {c: "mqin", ref: "q", text: "申报", m: {}}]), null);
});
