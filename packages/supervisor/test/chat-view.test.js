/**
 * 消息流投影 lib/chatView.js：过滤、去重、重派合并、指令前缀剥离与列表 key。
 *
 * 断言全部落在投影结果上：组件只消费 `view`，不参与这些判定。
 */

const test = require("node:test");
const assert = require("node:assert");

const {lib, close} = require("./web-lib.cjs");

let chatView;
let fmt;
let chatRows;
test.before(async () => {
  chatView = await lib("/src/lib/chatView.js");
  fmt = await lib("/src/lib/fmt.js");
  chatRows = await lib("/src/lib/chatRows.js");
});
test.after(close);

let seq = 0;

/** 造一条能通过过滤的消息；默认是监工对话层正文。 */
function msg(over = {}) {
  seq += 1;
  return {
    id: `19-U2S-${1000 + seq}`,
    role: "supervisor",
    kind: "say",
    text: `正文 ${seq}`,
    thread: "",
    at: `2026-11-27T10:00:${String(seq % 60).padStart(2, "0")}.000Z`,
    ...over,
  };
}

const HEARTBEATS = [
  "supervisor_tick",
  "tick_window",
  "dispatch_retry",
  "dispatch_forced_finished",
  "redispatch_capped",
  "worker_gone",
  "worker_killed",
  "worker_looping_killed",
  "worker_heartbeat_rescued",
  "worker_reaped",
  "stalled",
];

test("① 心跳类事件全部被剔除", () => {
  const list = HEARTBEATS.map((event) => msg({event, text: `心跳 ${event}`}));
  const kept = msg({text: "真正的一条消息"});
  list.push(kept);
  const view = chatView.viewOf(list, {supervisor: true});
  assert.deepEqual(
    view.map((v) => v.m.event || ""),
    [""],
  );
  assert.equal(view[0].text, "真正的一条消息");
});

test("② 监工态剔除工作进程消息与非 capitalist 会话", () => {
  const view = chatView.viewOf(
    [
      msg({role: "worker", kind: "output", text: "工作进程输出"}),
      msg({thread: "19-P3", text: "别的线程"}),
      msg({event: "supervisor_answer", text: "监工回话"}),
      msg({thread: "capitalist:main", text: "监工主线程"}),
    ],
    {supervisor: true},
  );
  assert.deepEqual(
    view.map((v) => v.text),
    ["监工回话", "监工主线程"],
  );
});

test("③ 工作进程态剔除 capitalist:main", () => {
  const view = chatView.viewOf(
    [
      msg({thread: "capitalist:main", text: "主线程"}),
      msg({thread: "19-P3", text: "本线程"}),
    ],
    {supervisor: false},
  );
  assert.deepEqual(
    view.map((v) => v.text),
    ["本线程"],
  );
});

test("④ 正文等于回落标签的空白消息被剔除", () => {
  const view = chatView.viewOf(
    [msg({text: fmt.BLANK_LABEL}), msg({text: "有内容"})],
    {supervisor: true},
  );
  assert.deepEqual(
    view.map((v) => v.text),
    ["有内容"],
  );
});

test("⑤ SC- 指令卡的“调度指令：”前缀被剥掉且不改原对象", () => {
  const m = msg({id: "SC-7", text: "调度指令：重启监工", kind: "dispatch"});
  const view = chatView.viewOf([m], {supervisor: true});
  assert.equal(view[0].text, "重启监工");
  assert.equal(m.text, "调度指令：重启监工");
  assert.notEqual(view[0].m, m);
});

test("⑥ 两条以上重派通知合成一个 redispatch 项，挂在首条位置", () => {
  /* dispatch_retry 属心跳事件、已先被剔除；能上屏的重派记录是 kind=verdict 的裁决。 */
  const a = msg({id: "19-U2S-2001", kind: "verdict", text: "启动进程失败：端口占用"});
  const mid = msg({id: "19-U2S-2002", text: "中间这条"});
  const b = msg({id: "19-U2S-2003", kind: "verdict", text: "中断进程后重派"});
  const view = chatView.viewOf([a, mid, b], {supervisor: true});
  assert.equal(view.length, 2);
  assert.equal(view[0].c, "redispatch");
  assert.equal(view[0].items.length, 2);
  assert.deepEqual(
    view[0].items.map((x) => x.text),
    ["启动进程失败：端口占用", "中断进程后重派"],
  );
  assert.equal(view[1].text, "中间这条");
});

test("⑦ 同一 link 出现两次才 paired，assoc 只认服务端下发的 no", () => {
  const a = msg({id: "19-U2S-3001", link: "L1", no: "5", text: "指令一"});
  const b = msg({id: "19-U2S-3002", link: "L1", text: "回执一"});
  const c = msg({id: "19-U2S-3003", link: "L2", text: "指令二"});
  const d = msg({id: "19-U2S-3004", link: "L2", text: "回执二"});
  const view = chatView.viewOf([a, b, c, d], {supervisor: true});
  const byId = new Map(view.map((v) => [v.m.id, v]));
  /* 角标仅附在带 no 的消息上：link 只负责确认归属。 */
  assert.equal(byId.get("19-U2S-3001").assoc, "#05");
  assert.equal(byId.get("19-U2S-3002").assoc, "");
  /* link 两次但没有 no：角标留空，不用 link 末位拼号。 */
  assert.equal(byId.get("19-U2S-3003").assoc, "");
  /* 只出现一次的 link 不建立归属。 */
  const once = chatView.viewOf([msg({id: "19-U2S-3009", link: "L9", no: "9", text: "单独一条"})], {supervisor: true});
  assert.equal(once[0].assoc, "");
});

test("⑧ 列表 key 带类别：同编号的监工正文与用户原话不撞", () => {
  const id = "19-U2S-4001";
  const view = chatView.viewOf(
    [msg({id, role: "supervisor", kind: "say", text: "监工说"}), msg({id, role: "user", text: "用户说"})],
    {supervisor: true},
  );
  assert.equal(view.length, 2);
  assert.notEqual(view[0].key, view[1].key);
  assert.ok(view[0].key.includes("|"));
});

test("⑨ 失败感知：单次失败与根因诊断不当作心跳剔除，按普通消息带原因显示", () => {
  const reaped = msg({event: "dispatch_reaped", text: "回收执行进程：1-2 已按失败结束，等待重派（退出码 1）"});
  const diagnosed = msg({event: "dispatch_failure_diagnosed", text: "1-2 失败原因：unknown｜没有可读日志"});
  const orphan = msg({event: "dispatch_orphan", text: "派单 1-2 判定失败，进程已退出"});
  const view = chatView.viewOf([reaped, diagnosed, orphan], {supervisor: true});

  assert.equal(view.length, 3, "三条失败消息都要显示，不能当作心跳剔除");
  assert.ok(view.some((v) => String(v.text).includes("退出码 1")), "异常退出带退出码");
  assert.ok(view.some((v) => String(v.text).includes("unknown") && String(v.text).includes("没有可读日志")), "根因诊断带原因与结论");
  assert.ok(view.some((v) => String(v.text).includes("判定失败")), "orphan 按普通失败消息展示，不收进重派组");
});

test("⑩ 工具行保留在工作进程一侧：不按活动条过滤掉", () => {
  const tool = msg({
    id: "19-proc-1795000000000-tool-1",
    role: "worker",
    kind: "tool",
    text: "读取 a.ts",
    status: "ok",
    result: "文件内容",
  });
  const view = chatView.viewOf([tool], {supervisor: false});
  assert.equal(view.length, 1, "工具行不能被投影过滤");

  const rows = chatRows.rowsOf(chatRows.seqOf(view), {workerWord: "工作进程", capitalWord: "监工"});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].c, "tool");
  assert.equal(chatRows.sideOf("tool"), "worker");
  assert.equal(chatRows.isBlock(rows[0]), false, "工具行按行渲染，不占整块");
});

test("⑪ 连续的思考与工具合成一段轨迹，正文将其隔开", () => {
  const rows = chatView.viewOf([
    msg({id: "19-proc-1795000000000-think-1", role: "worker", kind: "thinking", text: "想一想"}),
    msg({id: "19-proc-1795000000000-tool-2", role: "worker", kind: "tool", text: "读 a", status: "ok"}),
    msg({id: "19-proc-1795000000000-tool-3", role: "worker", kind: "tool", text: "读 b", status: "ok"}),
    msg({id: "19-proc-1795000000000-out-1", role: "worker", kind: "output", text: "说一句"}),
    msg({id: "19-proc-1795000000000-tool-4", role: "worker", kind: "tool", text: "读 c", status: "ok"}),
  ], {supervisor: false});
  const grouped = chatRows.groupRuns(rows);

  assert.equal(grouped.length, 3, "思考与两个工具并成一块，正文与后一个工具各自成块");
  assert.equal(grouped[0].c, "trace");
  assert.equal(grouped[0].items.length, 3);
  assert.equal(grouped[1].c, "worker");
  assert.equal(grouped[2].c, "trace");
  assert.equal(chatRows.sideOf("trace"), "worker");
  assert.equal(chatRows.isBlock({c: "trace", fold: false}), false, "轨迹按行渲染，不占整块");
});

test("⑫ 监工发给工作进程的派单与答复靠右，对用户的回话留在左侧", () => {
  const cases = [
    {kind: "dispatch", text: "清理 packages", expect: "supervisorcmd"},
    {kind: "verdict", event: "mq_message", role: "worker", text: "核对任务根现状后按清单执行", expect: "mqin"},
    {kind: "verdict", event: "mq_triage", text: "处理结论：通过", expect: "supervisorcmd"},
    {kind: "verdict", event: "worker_start", text: "开始执行 #96-2", expect: "sys"},
    /*
     * 对话层下发的追加：落盘时只写 kind: "say"，收件人靠编号方向段 `S2W` 认。
     * 早期记录没有 audience 字段，只看 kind 会当成对用户的回话排到左侧。
     */
    {kind: "say", id: "158-S2W-1796991038504", text: "验证阶段禁止执行全量测试", expect: "supervisorcmd"},
  ];
  for (const c of cases) {
    const m = msg({thread: "88-P1", ...c});
    assert.equal(chatView.cls(m, {supervisor: false}), c.expect, `${c.kind}/${c.event || "-"} 在进程面板的类别`);
  }
  assert.equal(chatView.cls(msg({kind: "dispatch"}), {supervisor: true}), "supervisorsay", "监工面板里派单是监工发出的话");
  // 监工面板只有用户的话靠右：监工发给工作进程的指令也归到监工这一侧。
  assert.equal(
    chatView.cls(msg({
      kind: "say",
      id: "163-S2W-1796991035352",
      text: "追加 验证阶段禁止执行全量测试"
    }), {supervisor: true}),
    "supervisorsay",
    "监工面板里发给工作进程的指令仍留在左侧",
  );
  // 投影对缺 audience 的记录一律写 "user"，进程面板按方向段再认一次收件人。
  const legacy = chatView.viewOf(
    [msg({
      thread: "88-P1",
      kind: "say",
      id: "158-S2W-1796991038504",
      audience: "user",
      text: "验证阶段禁止执行全量测试"
    })],
    {supervisor: false},
  );
  assert.equal(legacy[0].c, "supervisorcmd", "历史记录缺 audience 时仍按方向段排到发件一侧");
  assert.equal(chatRows.placementOf(legacy[0]), "end");
  assert.equal(chatRows.sideOf("supervisorcmd"), "capitalist", "右侧消息仍归监工一侧，换侧时分隔线照常出现");
  assert.equal(chatRows.bubblePlacement("supervisorcmd"), "end");
  assert.equal(chatRows.sideOf("mqin"), "worker", "申报靠工作进程一侧");
  assert.equal(chatRows.bubblePlacement("mqin"), "start");
  assert.equal(chatRows.bubblePlacement("supervisorsay"), "start");
});

test("⑬ 转发给工作进程的发言按收件方排列，前缀在进程面板里隐去", () => {
  const relay = () => msg({thread: "88-P1", kind: "say", text: "已转告工作进程：未有按语境改为无或没有"});

  const work = chatView.viewOf([relay()], {supervisor: false});
  assert.equal(work.length, 1);
  assert.equal(work[0].c, "supervisorcmd", "进程面板里转告语靠右");
  assert.equal(work[0].text, "未有按语境改为无或没有", "转发前缀由位置表达，正文里不再重复");

  const sup = chatView.viewOf([relay()], {supervisor: true});
  assert.equal(sup.length, 0, "属于某一派单的转告语不进监工面板，那里只收监工与用户的对话");

  const plain = chatView.viewOf([msg({thread: "88-P1", kind: "say", text: "这单先停一下"})], {supervisor: false});
  assert.equal(plain[0].c, "supervisorsay", "对用户的回话留在左侧");
  assert.equal(plain[0].text, "这单先停一下");
});

/**
 * 操作按钮的判据：引用看身份，复制看类别。
 *
 * 派单记录与派单卡在界面上以派单号（`#98`）标识，据此引用可定位到具体派单；
 * 日志分块只有 `任务号-proc-时间戳-段-块键`，引用出去会在提示词里落一个体系外编号，因此不给引用。
 * 工作进程的正文一段接一段，每段都挂复制图标会把日志切成碎片，因此不提供复制。
 */
test("⑭ 身份一处算定：消息与播报可引用，工作进程的过程输出不挂图标", () => {
  const record = msg({id: "98-1", kind: "verdict", event: "supervisor_cmd", no: "98", text: "已派单"});
  const event = msg({id: "98-proc-1796000000000-event-1", view: true, no: "98", kind: "verdict", text: "进程提醒"});
  const plain = msg({
    id: "S0-proc-1796000000000-event-1",
    view: true,
    kind: "say",
    event: "supervisor_reply",
    text: "复核发现缺口"
  });
  const out = msg({id: "98-proc-1796000000000-say-1", view: true, role: "worker", kind: "say", text: "输出一段"});
  const line = msg({id: "19-S2U-1796000000000", kind: "say", text: "监工回话"});
  const view = chatView.viewOf([record, event, plain, out, line], {supervisor: false});
  const byId = new Map(view.map((v) => [v.m.id, v]));

  const rec = byId.get("98-1");
  assert.equal(rec.quotable, true, "派单记录可引用");
  assert.equal(rec.quoteRef, "98", "没有消息编号时取派单号");
  assert.equal(rec.copyable, true, "对话里的卡片可整段复制");
  assert.equal(rec.proc, false);

  const blk = byId.get("98-proc-1796000000000-event-1");
  assert.equal(blk.quotable, true, "监工的事件播报是消息，可引用");
  assert.equal(blk.quoteRef, "98", "有派单号时取派单号");

  const reply = byId.get("S0-proc-1796000000000-event-1");
  assert.equal(reply.quotable, false, "事件投影出来的回复没有消息编号，不给引用");
  assert.equal(reply.quoteRef, "", "取不回来的串不能当引用目标");
  assert.equal(reply.copyable, false, "不能引用的地方也不给复制");
  assert.equal(reply.proc, false, "监工发言不属于过程输出");

  const wrk = byId.get("98-proc-1796000000000-say-1");
  assert.equal(wrk.proc, true, "工作进程的逐段输出是过程，不是消息");
  assert.equal(wrk.quotable, false, "过程输出不给引用");
  assert.equal(wrk.copyable, false, "过程输出不挂图标");

  const workerReply = msg({id: "19-W2U-1796000000001", role: "worker", kind: "say", text: "没有改成"});
  const replyRow = chatView.viewOf([workerReply], {supervisor: false})[0];
  assert.equal(replyRow.copyable, true, "工作进程的整段回复照常可复制");
  assert.equal(replyRow.quotable, true, "整段回复有消息编号，可引用");
  assert.equal(replyRow.proc, false, "整段回复不是过程输出");

  const msgRow = byId.get("19-S2U-1796000000000");
  assert.equal(msgRow.quoteRef, "19-S2U-1796000000000", "有消息编号时取消息编号，不用派单号");
  assert.equal(msgRow.quotable, true);
});
