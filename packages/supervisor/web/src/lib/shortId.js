/**
 * 队列编号：只用后端 `/api/threads` 下发的 `no`。
 *
 * 不本地补号：本地流水号会造出第三套编号，与任务号、派单号均对不上，是界面编号错乱的来源之一。
 * 后端没有号就不显示号。
 */
import {queueOrder} from "./queueOrder.js";
import {bareNoLabel} from "./no.js";

/**
 * 按队列顺序取号，返回 Map<会话 id, 两位号>。
 *
 * 号来自后端 `no`（任务号，已按派单号前缀归一）；为空时映射值为空串，模板据此不渲染编号。
 */
export function numberQueue(threads) {
  const map = new Map();
  for (const t of queueOrder(threads)) {
    const id = String(t?.id || "");
    if (!id) continue;
    const fromServer = String(t?.no || "").trim();
    map.set(id, fromServer ? bareNoLabel(fromServer) : "");
  }
  return map;
}
