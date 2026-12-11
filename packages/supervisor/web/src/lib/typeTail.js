/**
 * 打字机的纯换算：按码点切分与推进步长。
 *
 * 正文里可能有 emoji 与代理对，按码点切不能切开半个字符；推进步长随待打字数变大，
 * 服务端一次补一段时不至于逐字爬到超时，收到尾部时再慢下来给逐字的手感。
 */

/*
 * 逐字窗口：新消息第一次渲染时，超出这个长度的前缀整段给出，只有尾部逐字推进。
 *
 * 取值按「约 0.7 秒打完」定：每帧最多 STEP_MAX 个码点、33ms 一帧，900 约等于 22 帧。
 * 窗口太小（曾经是 300）时，六七百字的一段正文会整段出现，只有末尾几十个字在动，
 * 看上去就没有逐字效果。窗口只影响新消息的第一次渲染，同一编号后续增长仍从光标处续打。
 */
export const TYPE_TAIL = 900;

// 每帧最少 1 个、最多 40 个码点：待打越多推进越快。
const STEP_DIVISOR = 12;
const STEP_MAX = 40;

export function cpLen(text) {
  return text ? Array.from(text).length : 0;
}

export function cpSlice(text, count) {
  const cps = Array.from(String(text ?? ""));
  const n = Math.max(0, Math.min(cps.length, Math.floor(count) || 0));
  return cps.slice(0, n).join("");
}

// 新目标的起点：前缀直接显示，只打尾部窗口。
export function tailStart(total) {
  return Math.max(0, total - TYPE_TAIL);
}

export function typeStep(pending) {
  const left = Math.max(0, Math.floor(pending) || 0);
  if (left <= 1) return 1;
  return Math.min(STEP_MAX, Math.max(1, Math.ceil(left / STEP_DIVISOR)));
}
