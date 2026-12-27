/** 权限申请生命周期：等待裁决的申请随所属派单结束而作废。
 *  取消任务、清空归档时按派单范围关闭，收尾核对按状态兜底（含未补理由、未裁决的 open 申请）；
 *  否则失效申请会长期滞留于记录中，并可能阻塞后续同指纹申请。无派单归属的申请不在此处理。 */

import {GUARD_STATUS, GuardRequestsModel, type GuardRequest} from "../../model/guard/GuardRequestsModel";
import {GuardLedgerModel} from "../../model/guard/GuardLedgerModel";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";


// 已不再承载申请的派单状态：完成、取消。失败仍可能重试或重开，保持有效直到重派结论。
const CLOSED_STATUSES = new Set<string>([DISPATCH_STATUS.done, DISPATCH_STATUS.canceled]);
const REASON_CLOSED = "所属派单已结束或已取消，申请作废";
const REASON_MISSING = "所属派单已不在记录中，申请作废";


export class GuardLifecycleService {
  private static instance: GuardLifecycleService | null = null;

  static of(): GuardLifecycleService {
    return (GuardLifecycleService.instance ??= new GuardLifecycleService());
  }

  // 所属派单是否已不再承载申请：不存在，或已结束、已取消；无派单归属的申请保持有效。
  closedDispatch(root: string, dispatch: string): boolean {
    const id = String(dispatch ?? "").trim();
    if (!id) return false;
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id ?? "") === id);
    return !d || CLOSED_STATUSES.has(String(d.status ?? ""));
  }

  // 仍有对象的 escalated 申请：所属派单仍进行中，或无派单归属。接口与阻塞判定据此过滤遗留记录。
  activeEscalated(root: string): GuardRequest[] {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const status = new Map(rows.map((d) => [String(d.id ?? ""), String(d.status ?? "")]));
    return GuardRequestsModel.of().readGuardRequests(root).filter((r) => {
      if (r.status !== GUARD_STATUS.escalated) return false;
      const id = String(r.dispatch ?? "").trim();
      if (!id) return true;
      const st = status.get(id);
      return st !== undefined && !CLOSED_STATUSES.has(st);
    });
  }

  // 收尾核对：作废所属派单已结束、已取消或已不在记录中的等待裁决申请（含未裁决的 open 申请）。
  sweep(root: string, out: (line: string) => void): number {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const status = new Map(rows.map((d) => [String(d.id ?? ""), String(d.status ?? "")]));
    const dead = GuardRequestsModel.of().readGuardRequests(root).filter((r) => {
      if (r.status !== GUARD_STATUS.escalated && r.status !== GUARD_STATUS.open) return false;
      const id = String(r.dispatch ?? "").trim();
      if (!id) return false;
      const st = status.get(id);
      return st === undefined || CLOSED_STATUSES.has(st);
    });
    for (const rec of dead) {
      const id = String(rec.dispatch ?? "").trim();
      GuardLedgerModel.of().appendVoid(root, rec.id, status.has(id) ? REASON_CLOSED : REASON_MISSING);
    }
    if (dead.length > 0) out(`[监工] 已作废 ${dead.length} 条失效权限申请：所属派单已结束或不在记录中`);
    return dead.length;
  }

  /** 按派单范围作废等待用户裁决的申请：取消任务、清空任务时调用，范围与问题清理保持一致。 */
  closeEscalated(root: string, dispatchIds: readonly string[], reason: string): number {
    const want = new Set(dispatchIds.map((x) => String(x ?? "")).filter(Boolean));
    if (want.size === 0) return 0;
    return GuardLifecycleService.of().voidWhere(root, (r) => want.has(String(r.dispatch ?? "")), reason);
  }

  /** 清空全部任务：所有等待用户裁决的申请都失去对象，整批作废。 */
  closeAll(root: string, reason: string): number {
    return GuardLifecycleService.of().voidWhere(root, () => true, reason);
  }

  // 唯一写入口：只处理仍为 escalated 的记录；重复调用不会重复写 void。
  private voidWhere(root: string, match: (r: GuardRequest) => boolean, reason: string): number {
    const rows = GuardRequestsModel.of().readGuardRequests(root).filter(
      (r) => r.status === GUARD_STATUS.escalated && match(r),
    );
    for (const rec of rows) GuardLedgerModel.of().appendVoid(root, rec.id, reason || "申请作废");
    return rows.length;
  }
}
