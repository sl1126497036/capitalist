/**
 * 任务队列排序规则，左栏列表与消息编号共用同一顺序。
 *
 * 分档依次为进行中、排队中（含等待前置与待裁决）、异常、暂停中、已取消、已完成，与服务端
 * `model/rules/TaskOrderRules.ts` 的任务树分档保持同一顺序；同档按任务号从小到大，
 * 号相同时再按会话 id 正序收敛，轮询之间不乱序。
 *
 * 只管显示顺序：调度取单顺序由服务端 `compareQueueOrder` 决定。
 */

import {bucketOf} from "./thread.js";

const ALIVE = new Set(["running", "starting", "claimed"]);

export function isAlive(t) {
  return ALIVE.has(String(t?.status || ""));
}

// 分档序号，与服务端 `TaskOrderRules` 同一顺序；4 与 6 之间空出 5 给未登记档。
const TIER = {run: 0, queue: 1, bad: 2, paused: 3, canceled: 4, done: 6};

// 未登记的分类（服务端新增分类、旧载荷）排在已取消之后、已完成之前。
const TIER_UNKNOWN = 5;

// 分桶到分档：待裁决与排队同档，两者都在等下一步，只是等的对象不同（监工结论 / 启动名额）。
function tierOf(t) {
  const bucket = bucketOf(t);
  if (bucket === "review") return TIER.queue;
  return TIER[bucket] ?? TIER_UNKNOWN;
}

// 任务号是裸编号（`02`、`02-2`），只取第一段参与比较；读不出号的按最大序号对待，落在同档末尾。
function taskNoOf(t) {
  const m = /^(\d+)/.exec(String(t?.no ?? "").trim().replace(/^#/, ""));
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

// 比较器为纯函数，不读取入参以外的状态。
export function queueCompare(a, b) {
  const ra = tierOf(a);
  const rb = tierOf(b);
  if (ra !== rb) return ra - rb;
  // 号小的排在前面：先建的任务在上，与任务号的增长方向一致。
  const na = taskNoOf(a);
  const nb = taskNoOf(b);
  if (na !== nb) return na - nb;
  const ia = String(a?.id ?? "");
  const ib = String(b?.id ?? "");
  return ia === ib ? 0 : ia < ib ? -1 : 1;
}

// 返回按队列顺序排列的新数组，不改入参。
export function queueOrder(threads) {
  return (Array.isArray(threads) ? [...threads] : []).sort(queueCompare);
}
