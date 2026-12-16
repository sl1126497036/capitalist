/**
 * 本地回显的纯换算：发送后立即显示的消息，以及其与服务端消息的认领规则。
 * 不读时钟、不读存储：`at` / `now` 均由调用方给，便于对同一组输入复现结果。
 */
import {normSay} from "./chatMerge.js";

// 本地回显超过三分钟仍未保存则移除。
export const ECHO_TTL = 3 * 60 * 1000;
// 认领窗口：服务端时间不得早于本地回显的毫秒数。
const CLAIM_SKEW_MS = 4000;

// 追加一条本地回显；`id` 与 `at` 由调用方生成（同一进程内需唯一）。
export function pushEcho(list, {id, at, thread, text, attachments, skills, revocable, revoke_scope}) {
  const item = {
    id: String(id || ""),
    at: String(at || ""),
    role: "user",
    kind: "say",
    text: String(text || ""),
    status: "",
    thread: String(thread || ""),
    local: true,
    attachments: Array.isArray(attachments) ? attachments : [],
    // 生成消息时选中的技能：本地回显与刷新后回读的气泡均按这一项展示。
    skills: Array.isArray(skills) ? skills : [],
    // 发送后立即显示撤回入口，服务端结算为纯对话或派单收尾后由回读消息接管显隐。
    ...(revocable ? {revocable: true, revoke_scope: revoke_scope || "pending"} : {}),
  };
  return [...list, item];
}

// 移除超过 TTL 仍未保存的回显；没有变化时返回原数组（调用方可据此跳过赋值）。
export function pruneEchoes(list, now, ttl = ECHO_TTL) {
  const keep = list.filter((e) => now - (Date.parse(String(e.at || "")) || 0) < ttl);
  return keep.length === list.length ? list : keep;
}

/**
 * 渲染串：服务端消息 + 尚未被认领的本地回显（只取当前会话）。
 *
 * 认领要求同为本人、同文，且服务端时间不早于本地 4 秒——服务端保存后本地回显自动移除，
 * 未保存的留在末尾，避免用户因等待而看不到刚发送的内容。
 */
export function shownMessages(messages, echoes, sel) {
  const mine = echoes.filter((e) => String(e.thread || "") === String(sel));
  if (!mine.length) return messages;
  const left = mine.slice();
  const out = [];
  for (const m of messages) {
    out.push(m);
    if (String(m.role || "") !== "user") continue;
    const key = normSay(m.text);
    if (!key) continue;
    const at = Date.parse(String(m.at || "")) || 0;
    const i = left.findIndex((e) => normSay(e.text) === key && at >= (Date.parse(String(e.at || "")) || 0) - CLAIM_SKEW_MS);
    if (i >= 0) left.splice(i, 1);
  }
  return left.length ? [...out, ...left] : out;
}
