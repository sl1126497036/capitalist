/** `rebuild`：手动重建历史摘要。`rebuild <lane> <gen>` 重算一代（`rev + 1`），`rebuild all` 删 L1 摘要后按补扫重做。
 *  仅重算派生数据，不修改记录、不更换会话。 */

import {FoldService} from "../../context/FoldService";
import type {SupervisorResult} from "../../channel/DirectService";
import {RECEIPTS} from "./ReceiptsService";
import {ActionResultService} from "./shared/ActionResultService";
import type {ActionContext, ActionEntry} from "./Types";

export class RebuildAction {
  private static instance: RebuildAction | null = null;

  static of(): RebuildAction {
    return (RebuildAction.instance ??= new RebuildAction());
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root, arg} = ctx;
    const parts = arg.split(/\s+/).filter(Boolean);
    const first = parts[0] ?? "";
    if (!first) return ActionResultService.of().reject(RECEIPTS.rebuild.reject.missing);
    if (first === "all") {
      const r = new FoldService(root).rebuildAll();
      return {ok: true, reason: "", detail: RECEIPTS.rebuild.done.all(r.rebuilt, r.failed)};
    }
    const genText = parts[1] ?? "";
    if (!/^\d+$/.test(genText)) return ActionResultService.of().reject(RECEIPTS.rebuild.reject.badGen);
    const err = new FoldService(root).rebuildFold(first, Number(genText));
    if (err) return ActionResultService.of().reject(RECEIPTS.rebuild.reject.failed(err));
    return {ok: true, reason: "", detail: RECEIPTS.rebuild.done.one(first, Number(genText))};
  }

  static readonly entry: ActionEntry = {action: "rebuild", run: (ctx) => RebuildAction.of().run(ctx)};
}
