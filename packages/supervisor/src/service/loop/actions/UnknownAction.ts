/** 未注册动作的默认条目：承接空动作、旧记录动作与未来被删动作。入队时 `appendSupervisorDirective` 仍会拒绝
 *  未知的显式动作，因此这条条目主要覆盖旧记录与空动作；借助这条条目，分发函数无需 `if (!entry)` 分支。 */

import type {SupervisorResult} from "../../channel/DirectService";
import {RECEIPTS} from "./ReceiptsService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

export class UnknownAction {
  private static instance: UnknownAction | null = null;

  static of(): UnknownAction {
    return (UnknownAction.instance ??= new UnknownAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    const {action, d} = ctx;
    return ActionResultService.of().reject(RECEIPTS.unknown.action(action || d.text || "（空）"));
  }

  static readonly entry: ActionEntry = {action: "__unknown__", run: (ctx) => UnknownAction.of().run(ctx)};
}
