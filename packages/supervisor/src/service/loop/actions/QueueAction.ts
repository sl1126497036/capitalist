/**
 * `queue`：将派单插到队首，不抢占运行中的进程；抢占请用 promote。
 */

import {DispatchWriteModel} from "../../../model/dispatch/DispatchWriteModel";
import type {SupervisorResult} from "../../channel/DirectService";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {RECEIPTS} from "./ReceiptsService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

export class QueueAction {
  private static instance: QueueAction | null = null;

  static of(): QueueAction {
    return (QueueAction.instance ??= new QueueAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root, arg} = ctx;
    if (!arg) return ActionResultService.of().reject(RECEIPTS.queue.reject.missingArg);
    const qNo = /^\s*#\s*(\d{1,4})\b/.exec(arg);
    const qByNo = qNo ? ThreadNoService.of().dispatchOfThreadNo(root, Number(qNo[1])) : undefined;
    if (qNo && !qByNo) {
      return ActionResultService.of().reject(RECEIPTS.queue.reject.noSuchNo(String(qNo[1])));
    }
    const qTarget = qByNo ? String(qByNo.id) : arg;
    const q = DispatchWriteModel.of().frontDispatch(root, qTarget, "supervisor");
    if (!q) {
      return ActionResultService.of().reject(RECEIPTS.queue.reject.notQueued(arg));
    }
    return {ok: true, reason: "", detail: RECEIPTS.queue.done};
  }

  static readonly entry: ActionEntry = {action: "queue", run: (ctx) => QueueAction.of().run(ctx)};
}
