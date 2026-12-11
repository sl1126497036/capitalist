/** `ask`：用当前状态回答监工的问题。只读——陈述进行中的派单数量、派单构成、任务树规模、暂停状态、待裁决问题与下一步，
 *  不给建议、不改调度状态。句子结构在 `RECEIPTS.ask.answer`，这里只取数。 */

import {DispatchTreeRules} from "../../../model/rules/DispatchTreeRules";
import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";
import {InboxModel} from "../../../model/dispatch/InboxModel";
import {PauseModel} from "../../../model/record/PauseModel";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import type {SupervisorResult} from "../../channel/DirectService";
import {RECEIPTS} from "./ReceiptsService";
import {RetryStatsService} from "./shared/RetryStatsService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

export class AskAction {
  private static instance: AskAction | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): AskAction {
    return (AskAction.instance ??= new AskAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root, arg, d, state} = ctx;
    if (!arg) return ActionResultService.of().reject(RECEIPTS.ask.reject.missing);
    if (arg.length > 500) return ActionResultService.of().reject(RECEIPTS.ask.reject.tooLong);
    // ask 只读，不写状态；回答记为 supervisor_answer 事件，与派单节奏解耦。
    const answer = this.answerSupervisorQuestion(root, state, arg);
    LedgerModel.of().recordEvent(root, "supervisor_answer", {
      id: d.id,
      question: arg,
      answer,
      tick: SupervisorRecordModel.of().loadSupervisor(root)?.ticks ?? 0,
    });
    return {ok: true, reason: "", detail: RECEIPTS.ask.done};
  }

  // 统计当前状态并交给答复表组织答复：取数在本处完成，措辞在 `ReceiptsService`。
  answerSupervisorQuestion(
    root: string,
    state: { next_action?: string },
    question: string,
  ): string {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const inflight = rows.filter((d) => d.status === DISPATCH_STATUS.open || d.status === DISPATCH_STATUS.claimed).length;
    const done = rows.filter((d) => d.status === DISPATCH_STATUS.done).length;
    const failed = rows.filter((d) => d.status === DISPATCH_STATUS.failed).length;
    const forest = DispatchTreeRules.of().dispatchForest(rows);
    const pause = PauseModel.of().readPause(root);
    const asks = InboxModel.of().openInboxAsks(root).length;
    const capitalist = SupervisorRecordModel.of().loadSupervisor(root);
    const tick = capitalist?.ticks ?? 0;
    const parallel = capitalist?.max_workers ?? 0;

    const retries = [...new Set(rows.map((d) => d.shard ?? "").filter(Boolean))]
      .map((shard) => ({
        id: shard,
        n: RetryStatsService.of().shardRetry(rows.filter((d) => (d.shard ?? "") === shard)).failures
      }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n);

    return RECEIPTS.ask.answer({
      question,
      tick,
      parallel,
      inflight,
      rows: rows.length,
      done,
      failed,
      roots: forest.roots.length,
      pause: pause ? {drain: Boolean(pause.drain), reason: pause.reason || ""} : null,
      asks,
      retries,
      next: state.next_action ? String(state.next_action) : "",
    });
  }

  static readonly entry: ActionEntry = {action: "ask", run: (ctx) => AskAction.of().run(ctx)};
}
