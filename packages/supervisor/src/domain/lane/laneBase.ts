/**
 * 会话 lane 基名的唯一派生规则。
 *
 * 一个任务号对应一条会话基名：派单 id `4-1`、`4-2` 均为 `capitalist-4`，
 * 同一任务的重派、暂停恢复与换代都在该基名下续接。没有数字任务号的历史派单
 * （`D-<随机串>`）退化为按派单 id 派生，不与其他派单合并。
 *
 * 该函数同时作为上下文窗口配置的任务级作用域键，因此放在无状态的领域层，
 * 供会话调度与看板设置共用，避免两处各写一份任务号解析。
 */

function laneSlug(text: string): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** 由派单 id 得到任务会话基名；空 id 返回空串。 */
export function laneBaseOfDispatch(dispatchId: unknown): string {
  const raw = String(dispatchId ?? "").trim().replace(/^d-/i, "");
  if (!raw) return "";
  const taskNo = /^\d+/.exec(raw)?.[0] ?? "";
  // 任务号仅含数字；无任务号时用派单号自身，截断仅防超长标识。
  return `capitalist-${(taskNo || laneSlug(raw)).slice(0, 24)}`;
}
