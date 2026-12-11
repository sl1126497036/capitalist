/** 将已终结的派单重新开出：重开即重新派发一次——任务号不变、派单序 +1、原派单保持原终态（历史可查），新派单继承内容与派生链。
 *  不原地将原派单改回 `open`：否则无法统计派单次数，同一任务号也会对应两段执行。
 *  终止字段须 `delete` 而非置空——`done_at` / `retry_verdict` / `review_until` 任一存在均会重新阻断该派单。 */

import {DISPATCH_STATUS} from "../model/record/DispatchStatusModel";
import {IdLockTimeoutError} from "../model/record/IdLockModel";
import {DispatchReadsModel, type Dispatch} from "../model/record/DispatchReadsModel";
import {DispatchModel} from "../model/record/DispatchModel";
import {TasksModel} from "../model/record/TasksModel";
import {PauseModel} from "../model/record/PauseModel";


// 新派单上必须不存在的字段：保留将使调度将其视为已结束。
const TERMINAL_FIELDS = [
  "done_at",
  "review_until",
  "review_note",
  "retry_verdict",
  "retry_why",
  "by",
  "yielded_at",
  "yielded_by",
  "yield_rank",
  "rescued_at",
  "claimed_at",
  "worker",
  "session",
] as const;

/**
 * 重开一个已终结派单的统一入口：额度、凭证等人工确认恢复后，把对应派单重新入列。
 * 目标一律是派单 id，且必须是已终结的派单——按任务号找目标、判断是否在运行，都由调用方（`redo`）完成，
 * 此处不重复解析引用，也不猜状态。
 */
export class ReopenDispatchService {
  private static instance: ReopenDispatchService | null = null;

  static of(): ReopenDispatchService {
    return (ReopenDispatchService.instance ??= new ReopenDispatchService());
  }

  /**
   * @param why 重开原因，写入新派单的 `note`。
   * @returns 新建的派单；原派单不存在、仍进行中、或取号锁无法取得时返回 `null`。
   */
  reopenSettledDispatch(root: string, id: string, why: string): Dispatch | null {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const src = rows.find((d) => d.id === id);
    if (!src) return null;
    // 进行中的派单不是“重开”的对象：这属于另一条执行流程，调用方应先停止进程。
    if (src.status === DISPATCH_STATUS.open || src.status === DISPATCH_STATUS.claimed) return null;

    let issued: { no: number; attempt: number; dispatchId: string };
    try {
      issued = TasksModel.of().resolveDispatchNo(root, src.id);
    } catch (e) {
      // 取号失败按“未重开”处理，由调用方下一轮重试，不猜测派单号。
      if (e instanceof IdLockTimeoutError) return null;
      throw e;
    }

    const next = {
      ...src,
      id: issued.dispatchId,
      at: new Date().toISOString(),
      status: DISPATCH_STATUS.open,
      attempt: issued.attempt,
      source: "requeue" as const,
      lineage: String((src as Dispatch & { lineage?: string }).lineage ?? src.id),
      ...(why ? {note: why} : {}),
    } as Dispatch & Record<string, unknown>;
    for (const k of TERMINAL_FIELDS) delete next[k];

    /*
     * 追加而非整份重写：与其他写派单的路径一致，避免与并发写入互相覆盖。
     * 新派单的 `id` 由取号临界区先行占位，此处仅负责将记录补齐。
     */
    DispatchModel.of().appendRow(root, next as Dispatch);
    // 暂停期间重开的派单同样仅入列不执行，与新建派单一致。
    PauseModel.of().pauseOnCreate(root, String(next.id));
    TasksModel.of().ensureTaskForDispatch(root, next as Dispatch);
    return next as Dispatch;
  }
}
