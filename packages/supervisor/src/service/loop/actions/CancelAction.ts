// `cancel`：取消一条派单，复用 `cancelTask`，`canceled` 为终态、不再重派。取消记为用户发起：
// 监工只在回应用户消息时下发这条指令；监工自身的清理走重组、重建、清空，不经过这里。

import {TakeoverService} from "../TakeoverService";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {ACTOR} from "../../../model/record/DispatchStatusModel";
import type {SupervisorResult} from "../../channel/DirectService";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {RECEIPTS} from "./ReceiptsService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

export class CancelAction {
  private static instance: CancelAction | null = null;

  static of(): CancelAction {
    return (CancelAction.instance ??= new CancelAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root, arg} = ctx;
    const m = /^\s*#?\s*(\d{1,4})\b/.exec(arg);
    if (!m) return ActionResultService.of().reject(RECEIPTS.cancel.reject.missingArg);
    const no = Number(m[1]);
    // 包含终态派单：编号存在但派单已结束时返回“已经结束、无需取消”，不得按“不存在”拒绝。
    const hit = ThreadNoService.of().dispatchOfThreadNo(root, no, DispatchReadsModel.of().readDispatches(root), {
      includeDone: true,
    });
    if (!hit) return ActionResultService.of().reject(RECEIPTS.cancel.reject.noSuchNo(no));
    const r = TakeoverService.of().cancelTask(root, String(hit.id), {reason: "用户取消", by: ACTOR.user});
    if (!r) return ActionResultService.of().reject(RECEIPTS.cancel.reject.alreadyDone(no, String(hit.status)));
    return {
      ok: true,
      reason: "",
      detail: RECEIPTS.cancel.done(no, r.killed),
      dispatch: String(hit.id),
    };
  }

  static readonly entry: ActionEntry = {action: "cancel", run: (ctx) => CancelAction.of().run(ctx)};
}
