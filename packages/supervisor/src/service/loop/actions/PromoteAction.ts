/**
 * `promote`：将排队中的派单置顶并腾出并发槽位，立即执行；仅接受排队中的派单。
 * `preempt` 为真表示下一轮挂起一个运行中的任务以腾出槽位。
 */

import {TakeoverService} from "../TakeoverService";
import type {SupervisorResult} from "../../channel/DirectService";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {RECEIPTS, RECEIPT_JOIN} from "./ReceiptsService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

export class PromoteAction {
  private static instance: PromoteAction | null = null;

  static of(): PromoteAction {
    return (PromoteAction.instance ??= new PromoteAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root, arg} = ctx;
    if (!arg) return ActionResultService.of().reject(RECEIPTS.promote.reject.missingArg);
    // #NN 是任务号，与派单 id 分属不同命名空间，先经 dispatchOfThreadNo 转成派单 id。
    const noM = /^\s*#\s*(\d{1,4})\b/.exec(arg);
    const byNo = noM ? ThreadNoService.of().dispatchOfThreadNo(root, Number(noM[1])) : undefined;
    if (noM && !byNo) {
      return ActionResultService.of().reject(RECEIPTS.promote.reject.noSuchNo(String(noM[1])));
    }
    const target = byNo ? String(byNo.id) : arg;
    const r = TakeoverService.of().promoteTask(root, target, {by: "supervisor"});
    if (!r) return ActionResultService.of().reject(RECEIPTS.promote.reject.notFound(arg));
    if (!r.ok) return ActionResultService.of().reject(r.reason);
    const bits: string[] = [r.preempt ? RECEIPTS.promote.done.preempt : RECEIPTS.promote.done.queued];
    if (r.behind) bits.push(RECEIPTS.promote.done.behind(r.behind));
    else if (r.ahead > 0) bits.push(RECEIPTS.promote.done.ahead(r.ahead));
    if (r.already) bits.push(RECEIPTS.promote.done.already);
    return {ok: true, reason: "", detail: bits.join(RECEIPT_JOIN.bit)};
  }

  static readonly entry: ActionEntry = {action: "promote", run: (ctx) => PromoteAction.of().run(ctx)};
}
