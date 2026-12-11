/** 按分片独立统计连续失败次数与最后失败时间，done 清零。`ask` 据此回答「重派最多的分片」，
 *  而动作文件不能反向 import `TickService`，故随 `ask` 迁移；实现逐行照搬。 */

import {DISPATCH_STATUS} from "../../../../model/record/DispatchStatusModel";
import type {Dispatch} from "../../../../model/record/DispatchReadsModel";

export class RetryStatsService {
  private static instance: RetryStatsService | null = null;

  static of(): RetryStatsService {
    return (RetryStatsService.instance ??= new RetryStatsService());
  }

  shardRetry(rows: Dispatch[], resetAtMs = 0): { failures: number; lastAt: number } {
    let failures = 0;
    let lastAt = 0;
    for (const d of rows) {
      if (d.status === DISPATCH_STATUS.failed) {
        const ts = Date.parse(d.done_at ?? d.at);
        // 裁决或 --force 接管前的失败不计入，否则该分片会一直卡在重派上限。
        if (Number.isFinite(ts) && ts < resetAtMs) continue;
        failures += 1;
        if (Number.isFinite(ts)) lastAt = ts;
      } else if (d.status === DISPATCH_STATUS.done) {
        failures = 0;
        lastAt = 0;
      }
    }
    return {failures, lastAt};
  }
}
