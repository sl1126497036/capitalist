/** `instruct`：声明但仍无实现的动作——在 `CAPITALIST_ACTIONS` 中已声明名称、尚无实现，当前按「未知动作」拒绝。
 *  保留该条目而不恢复旧契约；留在注册表中，使「声明过的动作均有处理器」成为可检查的不变量。 */

import type {SupervisorResult} from "../../channel/DirectService";
import {RECEIPTS} from "./ReceiptsService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

export class InstructAction {
  private static instance: InstructAction | null = null;

  static of(): InstructAction {
    return (InstructAction.instance ??= new InstructAction());
  }

  run(_ctx: ActionContext): SupervisorResult {
    return ActionResultService.of().reject(RECEIPTS.unknown.action("instruct"));
  }

  static readonly entry: ActionEntry = {action: "instruct", run: (ctx) => InstructAction.of().run(ctx)};
}
