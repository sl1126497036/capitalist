/**
 * `reload`：重载落盘 snapshot 与 resume.json 并更换会话，不重启进程：进程重启由外部启动。
 */

import {TextUtils} from "../../../kernel/util/TextUtils";
import type {SupervisorResult} from "../../channel/DirectService";
import {SupervisorContextService} from "../../context/SupervisorContextService";
import {RECEIPTS} from "./ReceiptsService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

export class ReloadAction {
  private static instance: ReloadAction | null = null;

  static of(): ReloadAction {
    return (ReloadAction.instance ??= new ReloadAction());
  }

  async run(ctx: ActionContext): Promise<SupervisorResult> {
    const {root, policy, out} = ctx;
    try {
      const summary = await SupervisorContextService.of().beginReload(root, policy, {holdSec: 0, out});
      return {
        ok: true,
        reason: "",
        detail: RECEIPTS.reload.done(
          summary.gen,
          summary.before_chars,
          summary.after_chars,
          summary.reverify,
          summary.pending,
        ),
      };
    } catch (err) {
      return ActionResultService.of().reject(RECEIPTS.reload.failed(TextUtils.errText(err)));
    }
  }

  static readonly entry: ActionEntry = {action: "reload", run: (ctx) => ReloadAction.of().run(ctx)};
}
