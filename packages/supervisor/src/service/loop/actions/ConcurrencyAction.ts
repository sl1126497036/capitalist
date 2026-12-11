/** `concurrency`：只校验正整数并给答复。实际的 `next = n` 在 `applySupervisorDirectives` 中完成——
 *  并行度的生效点是调度循环的状态，不是动作答复，移进处理器会改变生效时机。 */

import type {SupervisorResult} from "../../channel/DirectService";
import {RECEIPTS} from "./ReceiptsService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

export class ConcurrencyAction {
  private static instance: ConcurrencyAction | null = null;

  static of(): ConcurrencyAction {
    return (ConcurrencyAction.instance ??= new ConcurrencyAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    const {arg} = ctx;
    const n = Number(arg);
    if (!Number.isInteger(n) || n < 1) return ActionResultService.of().reject(RECEIPTS.concurrency.reject.invalidArg(arg));
    // 并行度上限由用户设定。
    return {ok: true, reason: "", detail: RECEIPTS.concurrency.done(n)};
  }

  static readonly entry: ActionEntry = {action: "concurrency", run: (ctx) => ConcurrencyAction.of().run(ctx)};
}
