/**
 * 会话侧只读派生值的单一来源：派单匹配、状态归类、启动时刻、数值归一。
 * 只读入参，不取数、不读组件状态；数据源由调用方传入。
 * 不导入任何模块（`bucketOf` 不按 status 推导，只照搬服务端字段），避免形成环。
 */

/**
 * 会话到派单的匹配先按 dispatch id，再回落到同分片。
 * @param {{dispatch?: string, shard?: string}} thread
 * @param {Array<object>} dispatches 派单快照；由调用方原样提供，本函数不取数
 * @returns {object|null}
 */
export function dispatchOf(thread, dispatches) {
  if (!thread) return null;
  const ds = Array.isArray(dispatches) ? dispatches : [];
  if (thread.dispatch) {
    const d = ds.find((x) => x.id === thread.dispatch);
    if (d) return d;
  }
  if (thread.shard) {
    const d = ds.find((x) => x.shard === thread.shard);
    if (d) return d;
  }
  return null;
}

/**
 * 状态只读服务端下发的 `bucket`，前端不按 status 推导。
 *
 * 状态归类涉及 `exited` 的两种结局与取消派单的操作人判定，前端拿不到任务记录，
 * 自行推导会与计数、清空范围出现第三套规则。缺失字段按异常兜底，让问题可见。
 */
export function bucketOf(thread) {
  return String(thread?.bucket || "bad");
}

// 启动时刻毫秒值；缺失或非法为 0，便于直接参与比较。
export function startedAt(thread) {
  return Date.parse(thread?.started_at || "") || 0;
}

/**
 * 本次执行的起止时刻与耗时（秒）。
 *
 * 退出态的会话没有 `ended_at`，结束时刻回落到 `last_at`（最后一条消息）：
 * 工作进程退出后不会再产生消息，两者等价。耗时优先取服务端 `duration_sec`，
 * 重启后 `duration_sec` 仍准确；运行中按当前时刻补算，暂停只报已跑时长。
 * @param {object} thread
 * @param {number} [now] 当前时刻毫秒值，便于测试注入
 * @returns {{start: number, end: number, secs: number|null, live: boolean, paused: boolean}|null}
 *   排队与未启动的会话返回 null，由调用方回落到消息时间。
 */
export function runOf(thread, now = Date.now()) {
  const start = Date.parse(thread?.started_at || "");
  if (!Number.isFinite(start)) return null;
  const st = String(thread?.status || "");
  const fromServer = Number(thread?.duration_sec) > 0 ? Number(thread.duration_sec) : 0;
  if (st === "running" || st === "starting") {
    return {start, end: 0, secs: Math.max(fromServer, Math.round((now - start) / 1000)), live: true, paused: false};
  }
  if (st === "paused") {
    const pausedAt = Date.parse(thread?.last_at || "");
    return {start, end: Number.isFinite(pausedAt) ? pausedAt : 0, secs: fromServer || null, live: false, paused: true};
  }
  if (st === "queued" || st === "open" || !st) return null;
  const endMs = Date.parse(thread?.ended_at || thread?.last_at || "");
  return {
    start,
    end: Number.isFinite(endMs) ? endMs : 0,
    secs: fromServer || null,
    live: false,
    paused: false,
  };
}

// 数值归一：可转有限数则返回数字，否则返回 fallback（默认 null，供「—」占位）。
export function numOr(v, fallback = null) {
  return Number.isFinite(Number(v)) ? Number(v) : fallback;
}
