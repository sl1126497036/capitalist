/** `pause-tasks`：提问期间按任务暂停，防止其他任务在用户答复前继续运行。
 *
 *  与 `pause` 的区别：`pause` 写入暂停文件，停止的是整轮调度；本动作仅暂停指定的任务，
 *  其余任务照常排队。与看板上的“暂停”按钮的区别：本动作保留并发名额、不停止进程，
 *  并且将标记关联到当前待答问题，答复到达即解除，无需用户逐个恢复。
 *
 *  必须存在待答问题的原因：无问题时暂停若干任务属于纯手动操作，看板上的单条派单暂停已经覆盖，
 *  此时本动作只会多出一条无进程认领的挂起派单，且没有明确的解除方。
 */

import type {SupervisorResult} from "../../channel/DirectService";
import {InboxModel} from "../../../model/dispatch/InboxModel";
import {AskHoldService} from "../AskHoldService";
import {RECEIPTS} from "./ReceiptsService";
import type {ActionContext, ActionEntry} from "./Types";


export class PauseTasksAction {
  private static instance: PauseTasksAction | null = null;

  static of(): PauseTasksAction {
    return (PauseTasksAction.instance ??= new PauseTasksAction());
  }

  // `#71 #72`、`71,72`、`all` 均接受；`all` 表示除被提问任务外的所有任务。
  private parseTasks(arg: string): { all: boolean; nos: number[] } {
    const text = String(arg ?? "").trim();
    if (/^(all|全部)$/i.test(text)) return {all: true, nos: []};
    const nos = [...text.matchAll(/#?(\d+)/g)]
      .map((m) => Number(m[1]))
      .filter((n) => Number.isInteger(n) && n > 0);
    return {all: false, nos: [...new Set(nos)]};
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root} = ctx;
    const asks = InboxModel.of().openInboxAsks(root);
    if (asks.length === 0) {
      return {ok: false, reason: RECEIPTS.pauseTasks.reject.noAsk, detail: ""};
    }
    // 存在多条待答问题时关联到最新的一条：调度按时间推进，最后提出的问题才是当前的决定依据。
    const ask = asks.reduce((a, b) => (Number(b.at_ts ?? 0) >= Number(a.at_ts ?? 0) ? b : a));
    const picked = this.parseTasks(ctx.arg);
    const own = AskHoldService.of().taskNoOf(ask.dispatch);
    const targets = picked.all
      ? AskHoldService.of().openTaskNos(root).filter((n) => n !== own)
      : picked.nos.filter((n) => n !== own);
    if (targets.length === 0) {
      return {ok: false, reason: RECEIPTS.pauseTasks.reject.noTarget, detail: ""};
    }

    const r = AskHoldService.of().holdTasks(root, String(ask.id), targets, [String(ask.dispatch ?? "")]);
    InboxModel.of().markAskHold(root, String(ask.id), [...targets, ...(own > 0 ? [own] : [])]);
    ctx.detail(`[监工] 问${ask.id} 待答期间暂停任务 ${targets.map((n) => `#${n}`).join("、")}`);
    return {
      ok: true,
      reason: "",
      detail: RECEIPTS.pauseTasks.done(ask.id, r.marked.length, targets),
    };
  }

  static readonly entry: ActionEntry = {action: "pause-tasks", run: (ctx) => PauseTasksAction.of().run(ctx)};
}
