/** `resume`：清除暂停文件与派单标记。恢复派单是用户动作——监工对话层（`via: "capitalist"`）下发的请求会被拒绝，
 *  看板「恢复调度」使用 `via: "user"`，不受此限制。 */

import type {SupervisorResult} from "../../channel/DirectService";
import {PauseModel} from "../../../model/record/PauseModel";
import {RECEIPTS} from "./ReceiptsService";
import {PauseFileService} from "./shared/PauseFileService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

export class ResumeAction {
  private static instance: ResumeAction | null = null;

  static of(): ResumeAction {
    return (ResumeAction.instance ??= new ResumeAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root, d} = ctx;
    if (d.via === "capitalist") {
      return ActionResultService.of().reject(RECEIPTS.resume.reject.bySupervisor);
    }
    const had = PauseModel.of().readPause(root) !== null;
    const cleared = PauseFileService.of().clearPauseFile(root, "supervisor-direct");
    if (!cleared.ok) {
      return ActionResultService.of().reject(RECEIPTS.resume.reject.clearFailed(cleared.error ?? RECEIPTS.resume.reject.clearFallback));
    }
    return {ok: true, reason: "", detail: had ? RECEIPTS.resume.done.had : RECEIPTS.resume.done.idle};
  }

  static readonly entry: ActionEntry = {action: "resume", run: (ctx) => ResumeAction.of().run(ctx)};
}
