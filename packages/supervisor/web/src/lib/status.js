// 任务状态的单一来源：队列卡、状态条与详情面板共用，避免同一派单两处措辞不一致。
import {t as tr} from "./i18n.js";
import {noLabel} from "./no.js";

/**
 * 只读取服务端的 `settled`，不在前端反查派单记录（接口只下发最近一批）。
 * 缺少 `settled` 时按结束码判定：只有已完成与已取消算“了结”。
 */
export function settled(t) {
  if (typeof t?.settled === "boolean") return t.settled;
  const k = String(t?.end || "");
  return k === "done" || k === "canceled";
}

/**
 * 结束码 → 词与配色。码由服务端按派单记录算定（`ThreadSummary.end`），界面只查这张表。
 *
 * 不按 `status` 推导：进程状态只说明进程的退出方式，分不出“上报后被回收”“判定失败放弃重派”
 * 和“取消”，同一派单会在列表、状态条与输入区各出一种说法。
 */
const END_WORD = {
  done: {word: "已完成", tone: "done"},
  canceled: {word: "已取消", tone: "cancel"},
  failed: {word: "异常", tone: "bad"},
  judging: {word: "待裁决", tone: "warn"},
  retry: {word: "待重派", tone: "warn"},
};

/**
 * 用户答复已提交、监工尚未完成判定和恢复时的过渡状态。
 *
 * 此时派单记录可能仍停在 paused，但语义不是手动暂停；左栏卡片和消息流状态条共用此文案。
 */
export function askHoldWord(t) {
  return t?.ask_state === "answering" ? tr("正在续接") : "";
}

/**
 * 会话的结局：`{kind, word, tone}`，未到结局时 `kind` 为空串。
 *
 * `judging` 与 `retry` 已停止运行但尚未结案：前者等待监工裁决，后者等待下一轮重派。
 */
export function endOf(t) {
  const k = String(t?.end || "");
  const hit = END_WORD[k];
  if (!hit) return {kind: "", word: "", tone: "idle"};
  return {kind: k, word: tr(hit.word), tone: hit.tone};
}

/**
 * 派单历史：一次尝试一行，给会话面板的“派单”弹层用。
 *
 * 最后一次尝试即当前所在的派单，没有结局时按行上的状态出词（排队、运行中、暂停中），
 * 与左栏卡片同一张表；前面的尝试各取对应的结束码。
 *
 * 取消只写操作人：记录里的 note 是“用户取消”这类转写，接在状态词后造成重复。
 */
export function attemptRows(t) {
  const list = Array.isArray(t?.attempts) ? t.attempts : [];
  return list.map((a, i) => {
    const last = i === list.length - 1;
    const hit = END_WORD[String(a?.end || "")];
    return {
      key: `${String(a?.no || "")}-${i}`,
      no: noLabel(a?.no || ""),
      word: hit ? tr(hit.word) : (last ? statusWord(t) : ""),
      tone: hit?.tone || "idle",
      note: String(a?.reason || "") || actorWord(a?.by),
      last,
    };
  });
}

/**
 * 状态词表的单一来源：左栏状态位、排队分类、引用卡与详情面板共用一张表。
 *
 * 终态按结束方式各给一词——已完成 / 已取消 / 异常，不再合并成“已结束”。
 * 取消只有一种写法：关闭、中断、作废、撤回在记录里均是 `canceled`；
 * 是用户还是监工做的，由 `by` 单独表达，不混进状态词。
 */
export const STATUS_WORD = {
  running: "运行中",
  starting: "启动中",
  claimed: "已领取",
  queued: "排队",
  paused: "暂停中",
  held: "接管中",
  done: "已完成",
  finished: "已完成",
  canceled: "已取消",
  failed: "异常",
  orphan: "异常",
};

// 状态词：先取结束码，其余查表；未知状态返回空串，由调用方决定写法。
export function statusWord(t) {
  const end = endOf(t);
  if (end.kind) return end.word;
  const k = STATUS_WORD[String(t?.status || "")];
  return k ? tr(k) : "";
}

/**
 * 任务树节点的状态词表。
 *
 * 树上的状态由后端按派单状态与前置判定算定，与会话面板的 `STATUS_WORD` 分属两套语义：
 * 树上 `waiting` 是等待前置任务、`failed` 为自身断链，混用一张表会将两件事说成一件。
 */
export const TREE_STATE_WORD = {
  running: "运行中",
  queued: "排队中",
  waiting: "等待前置任务",
  review: "待验收",
  done: "已完成",
  canceled: "已取消",
  failed: "失败",
};

// 树节点状态词；未知状态返回空串，卡片上不显示标签。
export function treeStateWord(state) {
  const k = TREE_STATE_WORD[String(state || "")];
  return k ? tr(k) : "";
}

/**
 * 操作人词条：`user` 是用户，`supervisor` 是监工。
 *
 * 只有完成与取消带操作人；进行中、排队、待裁决、待重派、异常均不带，空串表示不显示。
 */
export function actorWord(by) {
  const v = String(by || "");
  if (v === "user") return tr("用户");
  if (v === "supervisor") return tr("监工");
  return "";
}

/**
 * 操作人后缀：`，操作者：用户`。空串表示这一行不显示操作人。
 *
 * 终态里只有完成与取消由人工触发，异常与进行中均不属于，故只认这两态；
 * 判断优先取结束码，记录缺失时才回落到 `status`。
 */
export function actorNote(t) {
  const s = endOf(t).kind || String(t?.status || "");
  if (s !== "done" && s !== "finished" && s !== "canceled") return "";
  const who = actorWord(t?.by);
  return who ? tr("，操作者：{who}", {who}) : "";
}
