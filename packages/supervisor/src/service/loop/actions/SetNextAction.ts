// `set-next`：将一句话登记为“下一步”，不修改派单状态。

import {TaskStateModel} from "../../../model/record/TaskStateModel";
import type {SupervisorResult} from "../../channel/DirectService";
import {RECEIPTS} from "./ReceiptsService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

export class SetNextAction {
  private static instance: SetNextAction | null = null;

  static of(): SetNextAction {
    return (SetNextAction.instance ??= new SetNextAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root, arg} = ctx;
    if (!arg) return ActionResultService.of().reject(RECEIPTS.setNext.reject.missing);
    if (arg.length > 500) return ActionResultService.of().reject(RECEIPTS.setNext.reject.tooLong);
    if (TaskStateModel.of().update(root, (s) => {
      s.next_action = arg;
    }) === null) {
      return ActionResultService.of().reject(RECEIPTS.setNext.reject.writeConflict);
    }
    return {ok: true, reason: "", detail: RECEIPTS.setNext.done(arg)};
  }

  static readonly entry: ActionEntry = {action: "set-next", run: (ctx) => SetNextAction.of().run(ctx)};
}
