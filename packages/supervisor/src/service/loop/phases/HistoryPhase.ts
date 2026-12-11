/** T14：历史折叠阶段。仅在两个时点执行——启动后的首个 tick 补扫缺失代、监工收尾时统一折叠全部当前代；
 *  换代时的折叠由各换代点就地完成，本阶段不重复执行。失败仅记录事件，不改变本轮调度结果。 */

import {FoldService} from "../../context/FoldService";
import type {TickPhase, TickContext, TickOutcome} from "./Types";

export class HistoryPhase {
  private static instance: HistoryPhase | null = null;

  static of(): HistoryPhase {
    return (HistoryPhase.instance ??= new HistoryPhase());
  }

  static readonly entry: TickPhase = {name: "history", run: (ctx) => HistoryPhase.of().run(ctx)};

  run(ctx: TickContext): Promise<TickOutcome> | TickOutcome {
    const rt = ctx.rt;
    if (!rt.historyBackfilled) {
      rt.historyBackfilled = true;
      try {
        new FoldService(rt.root).backfillHistory();
      } catch {
        // 补扫失败已由模块记录为 history_fold_failed，不阻断调度
      }
    }
    if (rt.stopping && !rt.historyClosed) {
      rt.historyClosed = true;
      try {
        new FoldService(rt.root).foldOpenLanes("root_closed");
      } catch {
        // 折叠收尾失败同样仅记录事件
      }
    }
    return {kind: "next"};
  }
}
