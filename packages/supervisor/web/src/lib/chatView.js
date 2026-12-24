/**
 * 消息流的正文投影：过滤、去重、重派合并、指令前缀剥离、附件行摘除，返回可渲染的纯对象数组。
 *
 * 只接收数据并返回数据，不碰 DOM、不发请求；渲染与滚动留在消息流组件。
 */

import {BLANK_LABEL, isSupervisorSpeech, msgRef} from "./fmt.js";
import {RELAY_PREFIX} from "../../../src/service/context/TermsService.ts";
import {dedupeMessages, isBlankMessage} from "./msgDedup.js";
import {isLog} from "./msgNoise.js";
import {dirOf, isProcNo, noLabel, refNo, refableOf} from "./no.js";
import {toneOf} from "./msgTone.js";
import {attOf} from "./attachments.js";

// 输出超过设定行数时按超长日志处理，默认收起，展开后在块内滚动。
export const LOG_FOLD_LINES = 40;

// 监工发给工作进程的消息：派单本身，以及针对工作进程来件的回执与裁决。
// 其余监工事件（进程起停等）是流程播报，不按对话消息排布。
const CMD_EVENTS = new Set(["mq_triage", "supervisor_cmd"]);
export const isCmdToWorker = (m) =>
  Boolean(m) && m.role === "supervisor" && (m.kind === "dispatch" || CMD_EVENTS.has(String(m.event || "")));

/*
 * 判断当前监工消息的收件人是否为工作进程。
 *
 * 三种证据按可信度排列，判据只集中在本节：
 * 1. 编号方向段 `S2W`——记录落盘时写下，改不了；
 * 2. 投影附上的 `audience`——后来的字段，早期追加记录没有；
 * 3. 转告前缀——没有消息号的老记录只剩该依据。
 *
 * 插话记录一律写 `kind: "say"`，只看类别会把发给工作进程的话排到左侧。
 * 本函数只回答收件人是谁，靠哪一侧由面板决定，见 {@link cls}。
 */
export const addressedToWorker = (m) =>
  Boolean(m) &&
  (dirOf(m.id) === "S2W" || String(m.audience ?? "") === "worker" || m.relayToWorker === true);

/*
 * 消息按角色与类型归类；`user` / `human` 的差别在于对话是否由监工接管。
 *
 * 两个面板各有各的对话双方，靠哪一侧跟着变：
 * 进程面板是「用户与监工 ↔ 当前派单」：发给工作进程的话靠右，工作进程自身的输出与过程靠左；
 * 监工面板是「用户 ↔ 监工」：只有用户的话靠右，监工说的全在左，包括监工发给工作进程的指令。
 */
export function cls(m, {held = false, supervisor = false} = {}) {
  if (String(m.event || "") === "mq_message") {
    // 进度通报只是过程信息，按工作进程正文排；正式申报才占一张卡，等监工回执。
    return m.mqkind === "progress" ? "worker" : "mqin";
  }
  if (m.role === "worker") {
    if (m.kind === "tool") return "tool";
    if (m.kind === "thinking") return "think";
    // 引擎诊断单独分档，渲染为系统消息样式的折叠块。
    if (m.kind === "engine") return "engine";
    // 进程非零退出由底部状态条表达，其历史正文不按失败着色。
    return "worker";
  }
  if (m.role === "user") return held ? "human" : "user";
  if (m.role === "supervisor") {
    // 进程面板按收件人排；监工面板只认对话双方，监工的话不分成两类。
    if (!supervisor && addressedToWorker(m)) return "supervisorcmd";
    if (m.kind === "say") return "supervisorsay";
    if (!supervisor && isCmdToWorker(m)) return "supervisorcmd";
    if (isSupervisorSpeech(m, supervisor)) return "supervisorsay";
    return "sys";
  }
  return "sys";
}

export const lineCount = (m) => String(m.text || "").split("\n").filter((x) => x.trim() !== "").length;

const FULL_EVENTS = new Set(["mq_message", "mq_triage", "supervisor_cmd"]);
export const isFullMsg = (m) => FULL_EVENTS.has(String(m?.event || ""));

/*
 * 工作进程的流式片断（思考、工具、逐段输出）：日志投影出来的过程，不是工作进程说的话。
 * 判据只看投影来源，不看渲染方式——整段回复 `view` 为空，才是消息。
 * 进度类申报也是过程通报：有消息编号，但含义与逐段输出相同，不按消息卡处理。
 */
export const isProgressNote = (m) =>
  String(m?.event || "") === "mq_message" && String(m?.mqkind || "") === "progress";

export const isProc = (m) =>
  Boolean(m) && m.role === "worker" && (m.view === true || isProgressNote(m));

const TRACE_FIELD =
  /"(?:request_?id|trace_?id|span_?id|parent_tool_use_id|tool_use_id|session_?id|stop_reason|usage)"\s*:/i;

export function isNoise(m) {
  if (!m || m.role === "user") return false;
  const kind = String(m.kind || "");
  if (kind === "debug" || kind === "trace" || kind === "log") return true;
  // 引擎调试块在日志解析不出正文时保留原文，按痕迹字段丢弃会让解析失败不可见。
  if (kind === "engine") return false;
  const s = String(m.text || "").trim();
  if (!s) return false;
  if (s.length > 40 && /^[[{]/.test(s) && TRACE_FIELD.test(s)) return true;
  return /^(?:trace|debug)\b/i.test(s);
}

const HEARTBEAT_EVENTS = new Set([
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
]);
export const isTick = (m) => HEARTBEAT_EVENTS.has(String(m?.event || ""));

export const belongsSupervisor = (m) => {
  const t = String(m?.thread || "");
  return t === "" || t === "capitalist" || t === "capitalist:main";
};

const CAPITALIST_SESSION_EVENTS = new Set([
  "supervisor_chat_ask",
  "supervisor_reply",
  "supervisor_answer",
  "mq_message",
  "supervisor_done",
  "dispatch_failed",
  "worker_launch_failed",
  "contract_error",
  "contract_refused",
  "supervisor_cmd",
  // 失败感知：单次失败（异常退出 / 无产出收尾）与根因诊断要进对话，不能当心跳剔除。
  "dispatch_orphan",
  "dispatch_reaped",
  "dispatch_failure_diagnosed",
  "dispatch_cascade_diagnosed",
  // 被拒指令的处置建议：拒绝原因之外，监工补的下一步做法。
  "supervisor_followup",
  "supervisor_recover",
]);
export const isSupervisorSessionEvent = (m) => {
  const e = String(m?.event || "");
  if (!e) return true;
  if (HEARTBEAT_EVENTS.has(e)) return false;
  if (!CAPITALIST_SESSION_EVENTS.has(e)) return false;
  // 指令结果消息只保留“失败”；“已执行”已由指令气泡上的状态标表达。
  return e !== "supervisor_cmd" || m?.ok === false;
};

// 同一任务的连续重开裁决合并为可展开的组，默认只显示最近一次。
const REDISPATCH_VERDICT = /^(启动进程|中断进程|进程\s*\S+\s*心跳超时)/;

export function isRedispatch(m) {
  const event = String(m?.event || "");
  // dispatch_orphan 是失败感知事件（单卡标记），不是重派通知，按普通消息展示原因。
  if (event === "dispatch_retry") return true;
  if (String(m?.kind || "") !== "verdict") return false;
  return REDISPATCH_VERDICT.test(String(m?.text || "").trim());
}

/*
 * 监工在进程面板转发给工作进程的发言带有转告前缀，前缀常量与服务端术语表共用。
 * 这类消息在进程面板中靠右展示，收件人已由位置表达，展示时移除前缀。
 */
export const isRelayToWorker = (m) =>
  Boolean(m) &&
  m.role === "supervisor" &&
  m.kind === "say" &&
  String(m.text || "").trimStart().startsWith(RELAY_PREFIX);

// 调度指令卡的认定条件为 id 以 SC- 开头且正文以“调度指令：”开头；前缀是服务端内部标记，显示前剥掉，卡片按普通消息保留。
export const DISPATCH_ECHO_PREFIX = "调度指令：";

export function isDispatchEcho(m) {
  return String(m?.id || "").startsWith("SC-") && String(m?.text || "").startsWith(DISPATCH_ECHO_PREFIX);
}

/**
 * 将原始消息投影成可渲染列表。
 * @param {Array<object>} messages
 * @param {{supervisor?: boolean, held?: boolean, root?: string, thumbs?: object, meta?: object}} ctx
 */
export function viewOf(messages, ctx = {}) {
  const supervisor = Boolean(ctx.supervisor);
  const held = Boolean(ctx.held);
  const kept = (Array.isArray(messages) ? messages : [])
    .filter((m) => !isNoise(m))
    .filter((m) => !supervisor || m?.role !== "worker")
    .filter((m) => !supervisor || belongsSupervisor(m))
    .filter((m) => !supervisor || isSupervisorSessionEvent(m))
    .filter((m) => supervisor || m?.thread !== "capitalist:main")
    .filter((m) => !(supervisor && isLog(m)))
    .filter((m) => !isTick(m))
    .filter((m) => !isBlankMessage(m, BLANK_LABEL))
    .filter((m) => String(m.text || "").trim() !== "" || String(m.cmd || "").trim() !== "");
  // 展示层再按同一说话人与归一后同文判重一次：同一来源 5 秒、S- 与 CH- 跨来源 2 分钟，规则见 lib/msgDedup.js。
  const list = dedupeMessages(kept).map((m) =>
    // 复制后再改字段，元素仍引用 props.messages，原地修改会污染上层数据。
    isDispatchEcho(m)
      ? {...m, text: String(m.text || "").slice(DISPATCH_ECHO_PREFIX.length).trim()}
      : !supervisor && isRelayToWorker(m)
        ? {...m, relayToWorker: true, text: String(m.text).trimStart().slice(RELAY_PREFIX.length).trim()}
        : m,
  );

  // 重派通知按同一任务合并，两条以上才收成组，组挂在第一条出现的位置。
  const redispatch = list.filter(isRedispatch);
  const grouped = [];
  if (redispatch.length > 1) {
    const refs = new Set(redispatch.map((m) => msgRef(m)));
    let anchor = null;
    for (const m of list) {
      if (!refs.has(msgRef(m))) {
        grouped.push(m);
        continue;
      }
      if (!anchor) {
        anchor = {__redispatch: []};
        grouped.push(anchor);
      }
      anchor.__redispatch.push(m);
    }
  } else {
    grouped.push(...list);
  }

  // 同一次派单的 SC- 指令卡与 supervisor_reply 说明在 link 同值且均显示时才建立归属关联。
  const linkCount = new Map();
  for (const m of list) {
    const k = String(m?.link || "");
    if (k) linkCount.set(k, (linkCount.get(k) || 0) + 1);
  }

  return grouped
    .map((item) => {
      if (item && item.__redispatch) {
        const items = item.__redispatch;
        const last = items[items.length - 1];
        return {
          m: last,
          c: "redispatch",
          tone: "",
          note: "",
          ref: `RD-${msgRef(items[0])}`,
          // 列表 key 带上类别：历史记录里监工正文与用户原话可能同编号，只按编号做 key 会冲突。
          key: `RD-${msgRef(items[0])}`,
          fold: false,
          huge: false,
          full: true,
          text: "",
          atts: [],
          skills: [],
          items: items.map((x) => ({
            ref: msgRef(x),
            at: x.at,
            text: String(x.text || ""),
          })),
        };
      }
      const m = item;
      const c = cls(m, {held, supervisor});
      const full = isFullMsg(m);
      // 语义片段按事件切分，长度天然受控，不再按行数折成块。
      const fold = !full && !m.seg && (c === "think" || (c === "worker" && lineCount(m) >= 6));
      const huge = !full && c === "worker" && lineCount(m) >= LOG_FOLD_LINES;
      // 本人消息的附件行渲染为图，监工与工作进程消息里的 [附件] 行只摘除文本。
      const mine = c === "user" || c === "human";
      const att = attOf(m, mine, {root: ctx.root, thumbs: ctx.thumbs, meta: ctx.meta});
      // link 同值出现两次以上才算归属确认；带 action 的按指令卡配色。
      const lk = String(m.link || "");
      const paired = Boolean(lk) && (linkCount.get(lk) || 0) >= 2;
      /*
       * 同一派单角标只认服务端下发的任务编号 no；缺 no 时不回落 `link` 末六位——
       * 末六位是从任意身份串尾部截出来的片段，会显示成 `#810523` 这类不存在的号。
       */
      const assoc = paired && String(m.no || "") !== "" ? noLabel(m.no) : "";
      const card = paired && String(m.action || "") !== "";
      // 颜色取 toneOf 的三档：bad 红、warn 琥珀、空为中性。
      const {tone, note} = toneOf(m);
      const proc = isProc(m);
      /*
       * 引用与复制只给能落地的身份：消息编号可以回查原文，派单号可以落到具体派单。
       * 过程号（第二段 `proc`）两者都不是，引用出去只会得到一个查不到的字符串，因此不认——
       * 既拦已经归类为过程的行，也拦下被视为 `no` 落下来的过程号。
       */
      const target = refableOf(m) ? String(m.id ?? "").trim() : String(m.no ?? "").trim();
      const refId = proc || isProcNo(target) ? "" : target;
      return {
        m,
        c,
        tone,
        note,
        ref: msgRef(m),
        // 列表 key 带上类别：历史记录里监工正文与用户原话可能同编号，只按编号做 key 会冲突。
        key: `${msgRef(m)}|${c}`,
        fold,
        huge,
        full,
        text: att.text || (att.list.length ? "" : m.text),
        atts: att.list,
        // 随带的技能：气泡按标签展示，取值来自消息流里的 skills 字段。
        skills: Array.isArray(m.skills) ? m.skills : [],
        assoc,
        // 引用角标：只显示合法消息编号，非消息（过程块、老记录）不给号。
        quoteLabel: refNo(m.quote),
        /*
         * 一行的身份只在本模块算一次：`refId` 有值就是可引用的消息，空串不可引用。
         * 引用目标按可用性依次取：消息编号（人和工作进程的往来）、派单号（派单卡与派单记录）。
         * 只有这两种号能落到具体对象；其余行（监工由事件投影出来的播报与对话层回复、
         * 工作进程的过程输出）没有编号，引用出去只会得到一个无法取回的字符串，因此不提供引用按钮。
         * 气泡、引用按钮、复制按钮、时间位置都据此判断，不再各自认 `view` 或 `no`。
         */
        quoteRef: refId,
        quotable: refId !== "",
        // 复制与引用同源：有编号（消息、派单卡与带号的事件回执）两样都有，事件播报与过程输出两样都没有。
        copyable: refId !== "",
        proc,
        card,
        // 带任务编号的派单卡与监工回复卡可跳转；编号缺失或归属不明时保持普通卡片。
        jump: c === "supervisorsay" && String(m.no || "") !== "",
      };
    })
    .filter((v) => v.c === "redispatch" || v.text.trim() !== "" || v.atts.length > 0 || v.skills.length > 0);
}
