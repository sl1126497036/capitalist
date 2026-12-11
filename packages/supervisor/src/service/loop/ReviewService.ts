/** 待确认（`review`）派单的编排：挂成待确认、到点自动结束。两件事均是「改派单行 → 同步任务池」两步，
 *  单条改写留在 `DispatchReviewModel`（`markReview` / `expireReviews`），本文件只串联顺序。
 *  超时结算必须与暂停判定一致（暂停期间不结算），判定逻辑在 Model，本文件不重复。 */

import {DispatchReviewModel} from "../../model/dispatch/DispatchReviewModel";
import type {Dispatch} from "../../model/record/DispatchReadsModel";
import {DispatchWriteModel} from "../../model/dispatch/DispatchWriteModel";
import {TasksModel} from "../../model/record/TasksModel";

export class ReviewService {
  private static instance: ReviewService | null = null;

  static of(): ReviewService {
    return (ReviewService.instance ??= new ReviewService());
  }

  /**
   * 将一个派单挂成“待确认”。
   *
   * @param windowMs 确认窗长度；到期后由 {@link sweepReviews} 改成已结束。
   * @returns 改后的行；派单已是终态或未改动时返回 `null`。
   */
  openReviewDispatch(root: string, id: string, note: string, windowMs: number): Dispatch | null {
    const row = DispatchReviewModel.of().markReview(root, id, note, windowMs);
    if (!row) return null;
    TasksModel.of().syncTaskForDispatch(root, row);
    return row;
  }

  /**
   * 结束到点的待确认派单，每轮调度调用一次。
   *
   * 自动结束也是结束：任务池必须同步更新，否则“已验收”永远缺结果。
   *
   * @returns 本次结束的派单，供监工记录与回显。
   */
  sweepReviews(root: string): Dispatch[] {
    const out = DispatchReviewModel.of().expireReviews(root);
    for (const d of out) TasksModel.of().syncTaskForDispatch(root, d);
    return out;
  }
}
