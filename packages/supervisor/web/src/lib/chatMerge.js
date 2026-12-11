/**
 * 消息合并的纯函数：时间戳解析、按稳定 id 合并后归位、本地回显的判同规则、验收条目拆行。
 * 不持有状态、不读时间与 DOM：时间戳由调用方写进消息，本模块只比较。
 */
import {msgRef} from "./fmt.js";
import {mergeInterject} from "./statusParts.js";

// 消息时间戳（毫秒）；格式不可解析时返回 null，排在末尾并保持原顺序。
export function msOf(v) {
  const t = Date.parse(String(v || ""));
  return Number.isFinite(t) ? t : null;
}

/*
 * 按稳定 id 合并，再按 at 归位。服务端窗口分页，未加载的历史消息可能后到，
 * 统一追加到尾部会排在新消息之后。同一时间戳与缺时间戳的条目保持原有相对次序；
 * 本地回显无 at，留在末尾。
 */
export function mergeMessages(prev, next) {
  /*
   * 身份键带角色：同编号但角色不同的两条是两条消息，按编号覆盖会丢失其中一条。
   * 正常路径由服务端保证编号唯一，本模块是兜底；角色相同仍按编号覆盖，
   * 工作进程输出块靠这一点原地增长。
   */
  const keyOf = (m) => `${msgRef(m)}|${String(m?.role || "")}`;
  const idx = new Map();
  prev.forEach((m, i) => idx.set(keyOf(m), i));
  const out = prev.slice();
  for (const m of next) {
    const key = keyOf(m);
    const at = idx.get(key);
    if (at === undefined) {
      idx.set(key, out.length);
      out.push(m);
    } else {
      out[at] = mergeInterject(out[at], m);
    }
  }
  // 稳定归位：有时间按时间升序，同一时间或两边均缺时间时用原下标保证次序稳定。
  const keyed = out.map((m, i) => ({m, i, t: msOf(m?.at)}));
  keyed.sort((a, b) => {
    if (a.t === null && b.t === null) return a.i - b.i;
    if (a.t === null) return 1;
    if (b.t === null) return -1;
    return a.t - b.t || a.i - b.i;
  });
  const sorted = keyed.map((x) => x.m);
  // 已读过的消息不因为滑出服务端窗口而消失；上限只防无限增长。
  return sorted.length > 1200 ? sorted.slice(sorted.length - 1200) : sorted;
}

// 判同忽略标点、空格与全半角，与 ChatPane 一致。
export function normSay(s) {
  return String(s || "")
    .replace(/^\[(?:附件|图\s*\d*)\][^\n]*$/gm, "")
    .replace(/[\s\u3000]+/g, "")
    .replace(/[，。、；：！？,.;:!?~～"'“”‘’（）()【】\[\]<>《》\-—_]/g, "")
    .toLowerCase();
}
