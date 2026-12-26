/**
 * 消息方向与编号切分。
 *
 * 固定以下四项：
 *   1. 承接方判定只看会话归属与请求声明：监工面板直发（thread 为空）、线程内监工介入
 *      都由监工承接，方向记 `U2S`；工作进程线程内的补充记 `U2W`。
 *   2. recordUserMessage 的方向必填，漏传直接失败，不再静默落成 `U2W`。
 *   3. 回复方向由发送方决定：监工回复记 `S2U`，工作进程回复记 `W2U`。两种回复共用一个
 *      `supervisor_reply` 事件，方向依发送方判定，不依事件名判定。
 *   4. 前端切分能覆盖同一毫秒连发时的序号后缀（`S0-U2S-<毫秒>-1`）与全部六个双向段。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");
const {pathToFileURL} = require("node:url");

const PKG = resolve(__dirname, "..");
const REFS = pathToFileURL(join(PKG, "web", "src", "lib", "msgRefs.js")).href;
const {ChatDirectionService, SUPERVISOR_THREAD, SUPERVISOR_VIA} = require(join(
  PKG,
  "dist/service/board/chat/ChatDirectionService.js",
));
const {MsgIdModel} = require("../dist/model/message/MsgIdModel.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {MessageWriteService} = require("../dist/service/board/chat/MessageWriteService.js");
const {IdentityService} = require("../dist/service/board/message/IdentityService.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const {DirectiveRefRules} = require("../dist/model/rules/DirectiveRefRules.js");
const NO_LIB = pathToFileURL(join(PKG, "web", "src", "lib", "no.js")).href;

function sandbox(name = "capitalist-msg-direction-") {
  const root = mkdtempSync(join(tmpdir(), name));
  for (const dir of ["ledger", "runtime", "config"]) {
    mkdirSync(join(root, ".capitalist", dir), {recursive: true});
  }
  return root;
}

// 沙箱里落盘的事件记录。
function readEvents(root) {
  return readFileSync(join(root, ".capitalist", "ledger", "events.jsonl"), "utf8")
    .trim().split("\n").map((l) => JSON.parse(l));
}

test("承接方：监工面板直发由监工承接", () => {
  assert.strictEqual(ChatDirectionService.of().chatCarrierOf({thread: "", via: ""}), "supervisor");
  assert.strictEqual(ChatDirectionService.of().chatCarrierOf({}), "supervisor");
  assert.strictEqual(ChatDirectionService.of().chatDirectionOf({thread: "", via: ""}), "U2S");
});

test("承接方：会话标成监工会话时同样由监工承接", () => {
  assert.strictEqual(ChatDirectionService.of().chatCarrierOf({thread: SUPERVISOR_THREAD, via: ""}), "supervisor");
  assert.strictEqual(ChatDirectionService.of().chatDirectionOf({thread: SUPERVISOR_THREAD, via: ""}), "U2S");
});

test("承接方：工作进程会话内的补充登记给工作进程", () => {
  assert.strictEqual(ChatDirectionService.of().chatCarrierOf({thread: "12-P1", via: ""}), "worker");
  assert.strictEqual(ChatDirectionService.of().chatDirectionOf({thread: "12-P1", via: ""}), "U2W");
});

test("承接方：会话内发起监工介入由监工承接，不受会话归属影响", () => {
  assert.strictEqual(ChatDirectionService.of().chatCarrierOf({thread: "12-P1", via: SUPERVISOR_VIA}), "supervisor");
  assert.strictEqual(ChatDirectionService.of().chatDirectionOf({thread: "12-P1", via: SUPERVISOR_VIA}), "U2S");
});

test("方向映射：承接方到方向段一一对应", () => {
  assert.strictEqual(MsgIdModel.of().userMsgDirectionOf("supervisor"), "U2S");
  assert.strictEqual(MsgIdModel.of().userMsgDirectionOf("worker"), "U2W");
});

test("方向拼装：六段双向方向由发送方与接收方决定", () => {
  const pairs = [
    ["user", "worker", "U2W"],
    ["user", "supervisor", "U2S"],
    ["worker", "supervisor", "W2S"],
    ["supervisor", "worker", "S2W"],
    ["supervisor", "user", "S2U"],
    ["worker", "user", "W2U"],
  ];
  for (const [from, to, dir] of pairs) {
    assert.strictEqual(MsgIdModel.of().directionOf(from, to), dir, `${from} -> ${to}`);
    assert.ok(MsgIdModel.of().isMsgNo(`19-${dir}-1795263657871`), `${dir} 应是合法方向段`);
  }
});

test("回复方向：监工回复记 S2U，工作进程回复记 W2U", () => {
  assert.strictEqual(MsgIdModel.of().replyDirectionOf("supervisor"), "S2U");
  assert.strictEqual(MsgIdModel.of().replyDirectionOf("worker"), "W2U");
});

test("回复编号：归属取触发消息的任务号，方向取发送方", () => {
  // 触发它的用户消息在 98 号任务里，回复沿用 98；方向按发送方取，不按事件名取。
  assert.match(MsgIdModel.of().replyMsgIdOf("worker", "98-U2W-1796817000000"), /^98-W2U-\d+(?:-\d+)?$/);
  assert.match(MsgIdModel.of().replyMsgIdOf("supervisor", "98-U2S-1796817000000"), /^98-S2U-\d+(?:-\d+)?$/);
  // 无触发消息（结束总结）归监工面板占位；任务号取不到时同样回落 S0。
  assert.match(MsgIdModel.of().replyMsgIdOf("supervisor"), /^S0-S2U-\d+(?:-\d+)?$/);
  assert.match(MsgIdModel.of().replyMsgIdOf("worker", "不是编号"), /^S0-W2U-\d+(?:-\d+)?$/);
});

test("提问编号：段位固定 Q，归属任务号取派单，无归属归 S0", () => {
  const root = sandbox();
  mkdirSync(join(root, ".capitalist", "inbox"), {recursive: true});
  const standalone = InboxModel.of().appendAsk(root, {question: "这一轮补派做到什么结果就算完成？", by: "supervisor"});
  const scoped = InboxModel.of().appendAsk(root, {
    question: "这一处按哪种口径改？",
    dispatch: "191-1",
    shard: "s1",
  });
  assert.match(standalone, /^S0-Q-\d+(?:-\d+)?$/, "监工的提问归 S0");
  assert.match(scoped, /^191-Q-\d+(?:-\d+)?$/, "工作进程的提问归所属派单的任务号");
  // 时间戳段与消息编号同源，可按同一套规则取归属任务号。
  assert.strictEqual(MsgIdModel.of().msgTaskNo(scoped), "191");
  // 同一毫秒连发时追加序号，与消息编号的处理一致。
  const ms = 1797254000000;
  assert.strictEqual(MsgIdModel.of().askId("S0", ms), `S0-Q-${ms}`);
  assert.strictEqual(MsgIdModel.of().askId("S0", ms), `S0-Q-${ms}-1`);
});

test("工作进程会话里：模型作答记 W2U，监工侧答复记 S2U", () => {
  const root = sandbox();
  const {ChatTurnService} = require("../dist/service/board/chat/ChatTurnService.js");
  const finish = (from, reply, applied) => ChatTurnService.of().finishWorkerTurn(
    root,
    {text: "这个完成了吗", thread: "98-P1"},
    {id: "98-U2W-1796817000000"},
    () => {
    },
    () => {
    },
    {from, reply, applied},
  );
  // 宿主会话作答：发送方是工作进程。
  finish("worker", "没有，还没改完", "");
  // 登记回执：同样的面板、同样的会话，但正文由监工侧写出，发送方是监工。
  finish("supervisor", "", "已登记到当前派单，执行中的进程随后会收到");
  const rows = readEvents(root).filter((r) => r.event === "supervisor_reply");
  const worker = rows.find((r) => r.from === "worker");
  const ack = rows.find((r) => r.from === "supervisor");
  assert.ok(worker && ack, "两种回复都应落盘");
  assert.match(worker.msg_id, /^98-W2U-\d+(?:-\d+)?$/, "工作进程作答记 W2U");
  assert.match(ack.msg_id, /^98-S2U-\d+(?:-\d+)?$/, "监工侧答复记 S2U");
});

test("抢占通知由调度层写出，记 S2U，与被打断的是哪一侧会话无关", () => {
  const root = sandbox("capitalist-msg-preempt-");
  const {ChatPreemptService} = require("../dist/service/board/chat/ChatPreemptService.js");
  ChatPreemptService.of().replyPreempted(root, {
    msgId: "98-U2W-1796817000000",
    text: "这个完成了吗",
    thread: "98-P1",
    sse: () => {
    },
    end: () => {
    },
  });
  const reply = readEvents(root).find((r) => r.event === "supervisor_reply");
  assert.strictEqual(reply.from, "supervisor");
  assert.match(reply.msg_id, /^98-S2U-\d+(?:-\d+)?$/);
});

test("消息登记：方向默认即失败，不再静默落成 U2W", () => {
  const root = sandbox();
  assert.throws(
    () => MessageWriteService.of().recordUserMessage(root, {text: "漏了方向"}),
    /用户消息缺少方向/,
    "缺方向应直接失败",
  );
  assert.throws(() => MessageWriteService.of().recordUserMessage(root, {
    text: "方向不是用户消息方向",
    direction: "S"
  }), /用户消息缺少方向/);
});

test("消息登记：监工承接的消息落成 U2S", () => {
  const root = sandbox();
  const msg = MessageWriteService.of().recordUserMessage(root, {
    text: "重试一次",
    direction: MsgIdModel.of().userMsgDirectionOf("supervisor")
  });
  /* 同一毫秒内生成多条时末段带序号，判定规则见 msgId.ts 的 `isMsgId`。 */
  assert.match(msg.id, /^S0-U2S-\d+(?:-\d+)?$/);
});

test("前端切分：带同毫秒序号的消息编号整段切出", async () => {
  const {splitMessageRefs} = await import(REFS);
  const parts = splitMessageRefs("引用 #S0-U2S-1795100679233-1 这条");
  const ref = parts.find((p) => p.type === "ref");
  assert.ok(ref, "应切出一个引用片段");
  assert.strictEqual(ref.raw, "#S0-U2S-1795100679233-1");
});

test("前端切分：工作进程回复与监工回复的编号同样可切", async () => {
  const {splitMessageRefs} = await import(REFS);
  for (const no of [
    "98-W2U-1796817073792",
    "98-S2U-1796817073792",
    "S0-S2U-1796817073792",
    "4-S2W-1796817073792",
    "4-W2S-1796817073792",
  ]) {
    const ref = splitMessageRefs(`引用 #${no} 这条`).find((p) => p.type === "ref");
    assert.ok(ref, `应切出引用片段：${no}`);
    assert.strictEqual(ref.raw, `#${no}`);
  }
});

test("前端切分：不带序号的消息编号与派单号保持原样", async () => {
  const {splitMessageRefs} = await import(REFS);
  const plain = splitMessageRefs("2-U2W-1795100679233").find((p) => p.type === "ref");
  assert.strictEqual(plain.raw, "2-U2W-1795100679233");
  const dispatch = splitMessageRefs("见 #2-3").find((p) => p.type === "ref");
  assert.strictEqual(dispatch.raw, "#2-3");
});

test("消息编号形态：只认任务号-方向-时间戳，其余一律不是", () => {
  for (const good of [
    "19-U2W-1795263657871",
    "19-U2S-1795263504973",
    "19-W2S-1795263504973",
    "19-S2W-1795263504973",
    "19-S2U-1795263504973",
    "19-W2U-1795263504973",
    "S0-S-1795263504973",
    "19-W-1795263504973",
    "19-U2S-1795100679233-1",
  ]) {
    assert.equal(MsgIdModel.of().isMsgNo(good), true, `应认成消息号：${good}`);
  }
  for (const bad of ["19-1", "19-P1", "n0fg0v", "19-P3#think-0", "19-proc-1795263657871-out-1", "", "19-1-U2W"]) {
    assert.equal(MsgIdModel.of().isMsgNo(bad), false, `不应认成消息号：${bad}`);
  }
});

test("过程号与块号：第二段固定 proc，段与块键跟在后面", () => {
  const procNo = IdentityService.of().procNo("19", 1795263657871);
  assert.equal(procNo, "19-proc-1795263657871");
  assert.equal(IdentityService.of().blockId(procNo, "out", 1), "19-proc-1795263657871-out-1");
  assert.equal(IdentityService.of().blockId(procNo, "engine", 1), "19-proc-1795263657871-engine-1");
  assert.equal(IdentityService.of().isProcNo(procNo), true);
  assert.equal(IdentityService.of().isProcNo("19-proc-1795263657871-tool-2"), true);
  assert.equal(IdentityService.of().isProcNo("19-U2W-1795263657871"), false);
  assert.equal(MsgIdModel.of().isMsgNo(IdentityService.of().blockId(procNo, "output", 16)), false);
});

test("过程号：同一毫秒按同一次重建的发号顺序追加序号，缺任务号时归 S0", () => {
  const next = IdentityService.of().procNoScope();
  assert.equal(next("19", 1795263657871), "19-proc-1795263657871");
  assert.equal(next("19", 1795263657871), "19-proc-1795263657871-1");
  assert.equal(next("19", 1795263657871), "19-proc-1795263657871-2");
  // 换一个任务号从头计数，互不影响。
  assert.equal(next("20", 1795263657871), "20-proc-1795263657871");
  assert.equal(next("", 1), "S0-proc-1");
  // 派单号与进程号都取首段当任务号。
  assert.equal(IdentityService.of().procNo("19-3", 5), "19-proc-5");
  assert.equal(IdentityService.of().procNo("19-P1", 5), "19-proc-5");
});

test("用户下发的调度指令方向段是 U2S，监工发给工作进程的才是 S2W", () => {
  const root = sandbox("capitalist-msg-form-");
  const byUser = DirectService.of().appendSupervisorDirective(root, {text: "resume", action: "resume"});
  assert.equal(byUser.ok, true);
  assert.match(byUser.rec.id, /^S0-U2S-\d+(?:-\d+)?$/, "界面上“我：”的气泡必须是用户消息编号");
  const bySupervisor = DirectService.of().appendSupervisorDirective(root, {
    text: "pause",
    action: "pause",
    via: "capitalist"
  });
  assert.equal(bySupervisor.ok, true);
  assert.match(bySupervisor.rec.id, /^S0-S2W-\d+(?:-\d+)?$/);
});

test("插话对外编号用消息编号，不再用记录行号", () => {
  const root = sandbox("capitalist-directive-ref-");
  const rec = DirectService.of().appendSupervisorDirective(root, {text: "resume", action: "resume"}).rec;
  const ref = DirectiveRefRules.of().directiveShortRef(rec);
  assert.match(ref, /^S0-U2S-\d+(?:-\d+)?$/, "回报与正文都用消息编号");
  assert.ok(!ref.startsWith("@"), "不得再发行号");
});

test("引用编号：消息给消息号，派单给派单号，哈希与过程块不给号", async () => {
  const {refNo} = await import(NO_LIB);
  assert.strictEqual(refNo("19-U2W-1795263657871"), "#19-U2W-1795263657871");
  assert.strictEqual(refNo("#S0-U2S-1795263504973"), "#S0-U2S-1795263504973");
  assert.strictEqual(refNo("19-1"), "", "派单卡没有消息号，不给引用编号");
  assert.strictEqual(refNo("n0fg0v"), "");
  assert.strictEqual(refNo("19-P3#think-0"), "");
  assert.strictEqual(refNo("19-P1"), "");
});

test("引用与复制按钮：只有带消息编号的真实消息可引用", async () => {
  const {refableOf} = await import(NO_LIB);
  assert.equal(refableOf({id: "19-U2W-1795263657871", kind: "say"}), true, "用户消息符合编号形态");
  assert.equal(refableOf({id: "19-S-1795263504973", kind: "say"}), true, "监工回复符合编号形态");
  /* 派单卡：身份是派单号，代表一张单，不是消息。 */
  assert.equal(refableOf({id: "19-1", kind: "dispatch"}), false, "派单卡的 id 不是消息编号");
  /* 过程块：思考、输出分块、进程提醒。 */
  assert.equal(refableOf({
    id: "19-proc-1795263657871-think-1",
    kind: "thinking",
    view: true
  }), false, "思考块的 id 不是消息编号");
  assert.equal(refableOf({
    id: "19-proc-1795263657871-event-1",
    kind: "verdict",
    view: true
  }), false, "进程提醒的 id 不是消息编号");
  /* 老记录或本地回显：身份是内容指纹或临时串。 */
  assert.equal(refableOf({id: "hhs87c", kind: "say"}), false, "内容指纹不是消息编号");
  assert.equal(refableOf({id: "L-m3k2-1", kind: "say"}), false, "本地回显不可引用");
  assert.equal(refableOf({kind: "say"}), false, "没有身份不可引用");
});

test("dispatch 建新单时消息号的任务号段取 S0，不从 target 反解旧任务号", () => {
  const root = sandbox("capitalist-dispatch-no-");
  // `dispatch` 建新单时派单号尚未生成；`target` 仅表示会话上下文中的派单，不得据此反解旧任务号。
  const disp = DirectService.of().appendSupervisorDirective(root, {
    text: "dispatch 再派一单做 X",
    action: "dispatch",
    arg: "做 X",
    target: "15-1",
    via: "capitalist",
  });
  assert.equal(disp.ok, true);
  assert.match(disp.rec.id, /^S0-S2W-\d+(?:-\d+)?$/, "dispatch 建新单时消息号的任务号段取 S0，不从 target 反解旧任务号");
  // `amend` 追加到既有派单时目标派单不变，任务号段仍由 `target` 反解。
  const amend = DirectService.of().appendSupervisorDirective(root, {
    text: "amend 补充",
    action: "amend",
    arg: "补充内容",
    target: "15-1",
    via: "capitalist",
  });
  assert.equal(amend.ok, true);
  assert.match(amend.rec.id, /^15-S2W-\d+(?:-\d+)?$/, "amend 追加到既有派单时，消息号沿用目标派单的任务号");
});
