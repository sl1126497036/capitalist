/** `wake`：单个恢复——由用户指定，或工作进程在申报中明确要求继续某一派单。仅解除这条派单的暂停，不解除全局暂停；
 *  全局暂停期间这条派单仍不参与调度。 */

import {LedgerModel} from "../../../model/record/LedgerModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {DispatchWriteModel} from "../../../model/dispatch/DispatchWriteModel";
import type {SupervisorResult} from "../../channel/DirectService";
import {RefsService} from "../RefsService";
import {RECEIPTS} from "./ReceiptsService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

export class WakeAction {
  private static instance: WakeAction | null = null;

  static of(): WakeAction {
    return (WakeAction.instance ??= new WakeAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root, arg} = ctx;
    if (!arg) return ActionResultService.of().reject(RECEIPTS.wake.reject.missingArg);
    const hit = RefsService.of().resolveDispatchRef(root, DispatchReadsModel.of().readDispatches(root), arg);
    if (!hit) return ActionResultService.of().reject(RECEIPTS.wake.reject.notFound(arg));
    const r = DispatchWriteModel.of().wakeDispatch(root, hit.id);
    if (!r) return ActionResultService.of().reject(RECEIPTS.wake.reject.cannotWake(hit.id));
    LedgerModel.of().recordEvent(root, "dispatch_wake", {
      dispatch: r.id,
      from: r.from,
      to: r.to,
      by: "supervisor-direct",
    });
    return {ok: true, reason: "", detail: RECEIPTS.wake.done(r.from, r.to)};
  }

  static readonly entry: ActionEntry = {action: "wake", run: (ctx) => WakeAction.of().run(ctx)};
}
