/** 树重建的落盘：将 `planRebuild` 算出的 close / reopen / keep 逐条写成补丁，一次整表写，并将改过的行同步进任务池投影。
 *  只改 `status` / `parent` / `parent_reason` / `retry_verdict` / `note`——正文、编号、时间、派生链一律不动：重建的是结构，不是历史。 */

import {Dispatch, DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {TasksModel} from "../../model/record/TasksModel";
import {ACTOR, DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {RebuildTreeRules, type RebuildPlan} from "../../model/rules/RebuildTreeRules";
import {TreeOpsModel, type TreePatch} from "../../model/dispatch/TreeOpsModel";

export class TreeRebuildService {
  private static instance: TreeRebuildService | null = null;

  static of(): TreeRebuildService {
    return (TreeRebuildService.instance ??= new TreeRebuildService());
  }

  /**
   * 落盘执行重建计划。
   *
   * 一次写完整个文件：中途失败不会留下“关了一半”的记录。
   */
  applyRebuild(root: string, plan: RebuildPlan): { canceled: number; reopened: number } {
    const at = new Date().toISOString();
    const rows = DispatchReadsModel.of().readDispatches(root);
    const byId = new Map(rows.map((d) => [String(d.id), d] as const));
    const patches = new Map<string, TreePatch>();
    const closing = new Set<string>();
    let reopened = 0;

    for (const it of plan.items) {
      const cur = byId.get(it.id);
      if (!cur) continue;

      if (it.action === "cancel") {
        if (DispatchStatusModel.of().isSettled(String(cur.status))) continue;
        closing.add(it.id);
        patches.set(it.id, {
          set: {
            status: DISPATCH_STATUS.canceled,
            done_at: at,
            by: ACTOR.supervisor,
            // `rebuilt_at` 是给重建流程看的记号：这一行由重建取消，而非执行完成。
            rebuilt_at: at,
            note: it.reason,
          },
          skipIfSettled: true,
        });
        continue;
      }

      if (it.action === "reopen") {
        const inReview = cur.status === DISPATCH_STATUS.reported || cur.status === DISPATCH_STATUS.review;
        const patch: Record<string, unknown> = {};
        if (cur.status !== DISPATCH_STATUS.open && !inReview) {
          patch.status = DISPATCH_STATUS.open;
          patch.done_at = "";
          patch.by = "";
          reopened += 1;
        }
        if (String((cur as { retry_verdict?: string }).retry_verdict ?? "") === "give_up") {
          patch.retry_verdict = "retry";
          patch.retry_why = `重建树后重新排队（${it.reason}）`;
        }
        if (it.parent) {
          patch.parent = it.parent;
          patch.parent_reason = it.parentReason;
          // `after` 是遗留形状，重建后统一用 `parent` 表达树边，删除以避免两套并存。
          patch.after = undefined;
        } else if (cur.parent) {
          patch.parent = "";
          patch.parent_reason = "";
        }
        if (Object.keys(patch).length > 0) patches.set(it.id, {set: patch});
        continue;
      }

      // keep：已完工的派单，只在需要补父边时处理（不常见）。
      if (it.parent && String(cur.parent ?? "") !== it.parent) {
        patches.set(it.id, {set: {parent: it.parent, parent_reason: it.parentReason}});
      }
    }

    const touched: Dispatch[] = TreeOpsModel.of().patchTree(root, patches);
    /*
     * 任务池是派单的投影，重建改了状态就必须同步。
     * 不同步的后果很直接：“已验收 10 / 失败待重试 11 / 未完成 11”不会更新，
     * 用户看着面板以为重建未生效，面板上还能看见旧数字，即视为未完成。
     */
    for (const n of touched) TasksModel.of().syncTaskForDispatch(root, n);
    return {canceled: touched.filter((d) => closing.has(String(d.id))).length, reopened};
  }

  // 监工启动时的一次性结构修复：记录是平的才重建，返回播报文案（空串表示不需要动）。
  autoRebuild(root: string): string {
    const check = RebuildTreeRules.of().looksFlat(root);
    if (!check.flat) return "";

    const plan = RebuildTreeRules.of().planRebuild(root);
    if (plan.stats.cancel === 0 && plan.stats.reopen === 0) return "";
    TreeRebuildService.of().applyRebuild(root, plan);
    return `已重建 ${plan.stats.trees} 棵树（未完工 ${check.inFlight} 条派单）`;
  }
}
