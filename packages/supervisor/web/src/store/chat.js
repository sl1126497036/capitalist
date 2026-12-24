/**
 * 对话：监工会话与工作进程会话的流式发送、插话、交还监工，以及发送期间的实时正文。
 *
 * 多条消息可并行发送，实时正文按会话各存一条；被抢占的旧轮先收尾，
 * 不能将新轮的占用标记一起删除。窗口级提示与页面级提示共用一个槽位，依据代次区分先后。
 */
import {computed, ref} from "vue";
import {t} from "../lib/i18n.js";
import {dropLive, dropWaitingTurn, putLive, settleLive} from "../lib/liveReply.js";
import {stream as apiStream} from "../api/client.js";

// 动作轮收尾后等卡片落成的最长时间：超过一个消息轮询周期（5s）仍无带 turn 的卡片就撤掉实时行。
const TURN_WAIT_MS = 8_000;

export function installChat(store) {
  // 正在等待模型回复的会话集合：回复未到或请求未结束前，状态条据此区分“生成中”与“回复结束”。
  store.talkBusy = ref(new Set());
  // 进行中的请求按计数记录，不用于判定能否发送：多条消息并行各自等待。
  store.inflight = ref(0);
  store.sending = computed(() => store.inflight.value > 0);

  store.sendSupervisor = (text, quote = null, skills = []) => talkTo(store, text, "", "", quote, skills);
  store.talkTo = (text, thread, via = "", quote = null, skills = []) => talkTo(store, text, thread, via, quote, skills);
  store.say = (text, quote) => say(store, text, quote);
  store.onSend = (text, quoteRef, meta) => onSend(store, text, quoteRef, meta);
  store.onHoldWorker = () => onHoldWorker(store);
  store.onHandback = () => onHandback(store);
}

// /api/capitalist-chat 为流式响应：正文逐字追加，思考与工具调用各占一行，返回最终的 done 事件供调用方收尾。
async function streamChat(text, thread, onDelta, via = "", quote = null, skills = []) {
  /*
   * 监工窗口不绑定任务会话：会话键只对任务会话有效，误传入会让服务端将动作视为会话内要求，
   * 折算为对某条派单的追加。本模块统一置空：空串或监工选择值均不下发。
   */
  const threadKey = String(thread || "").trim();
  const scoped = threadKey && threadKey !== "capitalist" ? threadKey : "";
  /*
   * 请求附带 ref 与首行摘要；后端按 ref 无法取得原文时用摘要回退，被引原文会拼入发给模型的内容。
   * 失败提示由请求入口按 scope 交给消息气泡（channel / dialog）处理，流内错误帧不再传给 onDelta。
   */
  return apiStream(
    "./api/capitalist-chat",
    {
      text,
      thread: scoped,
      // 介入标记只在任务会话里有意义，监工窗口一律不携带。
      via: scoped ? via || "" : "",
      ...(quote && quote.ref ? {quote: quote.ref, quote_text: String(quote.text || "").slice(0, 200)} : {}),
      // 界面选中的技能：后端写入派单正文，工作进程据此加载对应 SKILL.md。
      ...(Array.isArray(skills) && skills.length ? {skills} : {}),
    },
    onDelta,
  );
}

async function talkTo(store, text, thread, via, quote, skills, hooks = {}) {
  const mine = store.openTalk();
  // 流式响应按会话隔离；监工对话归一为 "capitalist"，与 chat-pane 的 sel 一致。
  const owner = thread || "capitalist";
  store.talkBusy.value = new Set(store.talkBusy.value).add(owner);
  const buf = {
    acc: "",
    think: "",
    tool: "",
    process: "",
    status: "",
    // 本条回复的编号与发起方：首帧带下来，实时正文与落成后的消息据此对齐。
    reply: "",
    from: "",
    // 本轮用户消息号：动作轮落成的卡片据此认领，气泡据此让位。
    turn: "",
    // 用户消息落盘后立即回传编号，本地回声据此支持撤回，不必等整轮结束刷新。
    onAccepted: typeof hooks.onAccepted === "function" ? hooks.onAccepted : null,
  };
  const paint = () => paintLive(store, mine, owner, buf);
  paint();
  try {
    const done = await streamChat(text, thread, (d) => onDelta(store, mine, owner, buf, d, paint), via, quote, skills);
    if (done) settle(store, mine, owner, buf, done);
    else if (store.talkCurrent(mine)) store.liveOut.value = dropLive(store.liveOut.value, owner);
  } catch (e) {
    // 失败时该轮没有落成的消息：保留实时正文会留下查不到原文的气泡。
    if (store.talkCurrent(mine)) store.liveOut.value = dropLive(store.liveOut.value, owner);
    if (store.talkCurrent(mine)) {
      store.putNotice({
        text: `${t("对话失败")} ${e instanceof Error ? e.message : String(e)}`,
        bad: true,
        thread: owner
      });
    }
  } finally {
    // 只有最新一轮才清除占用标记：被抢占的旧轮先收尾，不能将新轮的标记一起删除。
    if (store.talkCurrent(mine)) {
      const rest = new Set(store.talkBusy.value);
      rest.delete(owner);
      store.talkBusy.value = rest;
    }
  }
}

// 状态行只放过程：正文另有一条实时消息，两边不重复同一段话。
function paintLive(store, mine, owner, buf) {
  if (!store.talkCurrent(mine)) return;
  store.putNotice({text: buf.process || buf.status || t("已发出，等待模型回复"), bad: false, thread: owner});
  // 编号先于正文到达；没有编号时不写，免得这一行对不上落成后的消息。
  if (!buf.acc || !buf.reply) return;
  store.liveOut.value = putLive(store.liveOut.value, owner, {
    id: buf.reply,
    role: buf.from,
    text: buf.acc,
    at: new Date().toISOString(),
  });
}

function onDelta(store, mine, owner, buf, d, paint) {
  if (d.kind === "accepted") {
    if (d.id) buf.turn = String(d.id);
    if (d.id && buf.onAccepted) buf.onAccepted(String(d.id));
    return;
  }
  if (d.kind === "status") {
    if (d.reply) buf.reply = String(d.reply);
    if (d.from) buf.from = String(d.from);
    buf.status = t(String(d.text || ""));
    paint();
    return;
  }
  if (d.kind === "text") {
    buf.acc += d.text;
    buf.process = t("正在生成回复");
    paint();
    return;
  }
  if (d.kind === "thinking") {
    buf.think += d.text;
    buf.process = `${t("思考中")} ${buf.think.slice(-48)}`;
    paint();
    return;
  }
  if (d.kind === "tool") {
    buf.tool = String(d.name || t("工具"));
    buf.process = t("正在调用 {tool}", {tool: buf.tool});
    paint();
    return;
  }
  if (d.kind === "error") {
    if (store.talkCurrent(mine)) {
      store.liveOut.value = dropLive(store.liveOut.value, owner);
      store.putNotice({text: String(d.text || t("对话失败")), bad: true, thread: owner});
    }
    return;
  }
  if (d.kind === "preempted") {
    // 新一轮已接管本轮：本次请求未执行，提示用户消息仍需处理。
    if (store.talkCurrent(mine)) {
      store.liveOut.value = dropLive(store.liveOut.value, owner);
      store.putNotice({
        text: String(d.text || t("已被新消息打断")),
        bad: false,
        thread: owner
      });
    }
  }
}

/*
 * 收尾：显示正文取自服务端计算的 display 字段，前端不另行拼接。
 *
 * 普通轮用同一编号换成最终正文，落成后的消息到达即让位，打字机不重打；
 * 动作轮（收尾帧带 directive 表示有动作落成）正文已并入指令卡，该行先保留，
 * 待同一轮用户消息号（turn）的卡片下发后再撤，界面看到的是同一位置换成卡片，正文不会先消失。
 * 非动作轮或超时仍无卡片时撤行，不留永久等待的气泡。
 */
function settle(store, mine, owner, buf, done) {
  const applied = String(done.applied || "");
  const shown = String(done.display ?? done.reply ?? "").trim();
  if (store.talkCurrent(mine)) {
    store.putNotice({text: shown || applied || t("已处理"), bad: false, thread: owner, final: true});
  }
  if (!store.liveOut.value[owner]) return;
  if (shown) {
    store.liveOut.value = settleLive(store.liveOut.value, owner, {text: shown});
    return;
  }
  const turn = String(buf.turn || "");
  if (done.directive && turn) {
    store.liveOut.value = settleLive(store.liveOut.value, owner, {turn});
    window.setTimeout(() => {
      store.liveOut.value = dropWaitingTurn(store.liveOut.value, owner, turn, store.messages.value);
    }, TURN_WAIT_MS);
    return;
  }
  store.liveOut.value = dropLive(store.liveOut.value, owner);
}

// 追加消息只登记待办，不中断当前进程；quote 为 {ref, text}。
async function say(store, text, quote) {
  const t0 = store.curThread.value;
  if (!t0) {
    store.setNotice({text: t("没有可发送的进程"), bad: true});
    return false;
  }
  const body = {id: t0.worker || t0.id, shard: t0.shard || "", action: "say", text};
  if (quote && quote.ref) {
    body.quote = quote.ref;
    if (quote.text) body.quote_text = String(quote.text).slice(0, 200);
  }
  const r = await store.postJson("./api/command", body);
  if (!r.ok) {
    store.setNotice({text: `${t("插话失败")} ${r.data.error || r.data.reason || t("未知原因")}`, bad: true});
    return false;
  }
  store.setNotice({text: t("已登记"), bad: false});
  return true;
}

// 先插入本地回显再发送请求：输入框随即清空并可继续输入，请求只影响活行。
async function onSend(store, text, quoteRef, meta) {
  const isSupervisor = store.isSupervisor.value;
  const thread = isSupervisor ? "capitalist" : store.sel.value;
  // 监工消息可能派生派单，回声立即给撤回入口；工作进程会话的插话不走消息撤回，不显示。
  const echo = store.pushEcho(
    thread,
    meta?.text || text,
    meta?.attachments || [],
    meta?.skills || [],
    isSupervisor ? {revocable: true, revoke_scope: "pending"} : {},
  );
  const hooks = {
    onAccepted: (id) => {
      if (echo && id) echo.id = id;
    },
  };
  store.inflight.value += 1;
  try {
    if (isSupervisor || !store.curThread.value) {
      await talkTo(store, text, "", "", quoteRef, meta?.skills || [], hooks);
    } else {
      // 进程已结束也使用该对话接口：服务端在原会话里继续回答，不会将这次提问视为重新开启。
      await talkTo(store, text, store.curThread.value.id, meta?.via || "", quoteRef, meta?.skills || [], hooks);
    }
    store.load();
  } finally {
    store.inflight.value -= 1;
    store.pruneEchoes();
  }
}

// 暂停：进程结束、派单转入暂停状态并占用名额；恢复通过 wake 进行，同一会话继续运行。
async function onHoldWorker(store) {
  const t0 = store.curThread.value;
  if (!t0) return null;
  return store.applyAction({
    action: "hold-worker",
    // 会话键交由后端换算派单：进程号在暂停后就不再指向对应派单。
    body: {id: t0.id, shard: t0.shard || ""},
    text: (d, ok) =>
      ok
        ? `${t("已暂停")} ${t0.no ? `#${t0.no}` : t("工作进程")}`
        : `${t("暂停失败")} ${d.error || d.reason || t("未知原因")}`,
  });
}

// 交还监工按钮只在人工介入期间显示。
function onHandback(store) {
  const t0 = store.curThread.value;
  if (!t0) return null;
  return store.applyAction({
    action: "release",
    body: {id: t0.id, shard: t0.shard || ""},
    text: (d, ok) => (ok ? t("已交还监工，由监工继续处理") : `${t("交还失败")} ${d.error || t("未知原因")}`),
  });
}
