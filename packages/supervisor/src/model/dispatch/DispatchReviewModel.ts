import {AttachmentsRules} from "../rules/AttachmentsRules";
import {DISPATCH_STATUS, DispatchStatusModel} from "../record/DispatchStatusModel";
import {TasksModel} from "../record/TasksModel";
import {type WriteResult, DispatchModel} from "../record/DispatchModel";
import {DispatchReadsModel, type Dispatch} from "../record/DispatchReadsModel";

export class DispatchReviewModel {
  private static instance: DispatchReviewModel | null = null;

  static of(): DispatchReviewModel {
    return (DispatchReviewModel.instance ??= new DispatchReviewModel());
  }

  /**
   * 将派单置为“待确认”，只改派单行。
   *
   * 同步任务池由 `ReviewService` 接着做：任务池是第二份记录，属于编排；放在这里会形成
   * Model 内跨记录串联。`windowMs` 为确认窗口长度，过期由监工循环统一扫描。
   */
  markReview(root: string, id: string, note: string, windowMs: number): Dispatch | null {
    const got = DispatchModel.of().mutateRow(root, id, (cur) => {
      if (DispatchStatusModel.of().isTerminal(cur.status)) return null;
      return {
        ...cur,
        status: DISPATCH_STATUS.review,
        review_until: new Date(Date.now() + windowMs).toISOString(),
        ...(note ? {review_note: note} : {}),
      } as Dispatch;
    });
    if (!got.ok || !got.value.changed) return null;
    return got.value.row;
  }

  /**
   * 将到期的待确认派单改为已结束，整批一次写入磁盘，返回改动的行（任务池同步同上，在 Service）。
   *
   * 暂停期间不结算：到期自动结束会使暂停前“等确认”的派单变为已完成，无法恢复。
   */
  expireReviews(root: string, now = Date.now()): Dispatch[] {
    const out: Dispatch[] = [];
    DispatchModel.of().mutateRows(root, (rows) => {
      for (let i = 0; i < rows.length; i += 1) {
        const d = rows[i] as Dispatch;
        if (d.status !== DISPATCH_STATUS.review) continue;
        if (DispatchReadsModel.of().dispatchPaused(d)) continue;
        const until = Date.parse(String(d.review_until ?? ""));
        if (!Number.isFinite(until) || until > now) continue;
        const next: Dispatch = {
          ...d,
          status: DISPATCH_STATUS.done,
          done_at: new Date().toISOString(),
          ...(d.review_note ? {note: d.review_note} : {}),
        };
        delete next.review_until;
        delete next.review_note;
        rows[i] = next;
        out.push(next);
      }
      return out.length > 0 ? rows : null;
    });
    return out;
  }
}
