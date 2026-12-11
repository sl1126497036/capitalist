/** 森林异常播报：派单依赖成环与父节点缺失。`dependenciesSettled` 对这两种情况静默按「已满足」放行，
 *  若不单独播报并记录事件，派单会提前启动、顺序偏离计划。同一处只报一次，条件消失后删除键，再次出现时重新上报。 */

import {DispatchTreeRules} from "../../model/rules/DispatchTreeRules";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {NodeRefRules} from "../../model/rules/NodeRefRules";
import {DispatchReadsModel, Dispatch} from "../../model/record/DispatchReadsModel";
import {PrerequisitesRules} from "../../model/rules/GroupGraphRules";


import {ActionLogService} from "./actions/shared/ActionLogService";


// 本模块的可变状态。模块外不可见。
const state = {
  // 已上报的森林异常（成环 / 父节点缺失）。同一处只报一次；条件消失后删除键，再次出现时重新上报。
  forestWarned: new Set<string>(),
};

export class ForestAnomaliesService {
  private static instance: ForestAnomaliesService | null = null;

  static of(): ForestAnomaliesService {
    return (ForestAnomaliesService.instance ??= new ForestAnomaliesService());
  }

  // 上报成环与孤儿父节点：dependenciesSettled 对两者的处理是静默的。
  reportForestAnomalies(root: string, rows: Dispatch[], out: (s: string) => void): void {
    const f = DispatchTreeRules.of().dispatchForest(rows);
    const live = new Set<string>();
    // 播报统一走调用方出口：直接调用 `detail` 会让传入的回调收不到播报。
    ForestAnomaliesService.of().reportMultiPrereqOrphans(root, rows, f, live, out);
    for (const cyc of f.cycles) {
      const key = `cycle:${cyc.join(">")}`;
      live.add(key);
      if (state.forestWarned.has(key)) continue;
      LedgerModel.of().recordEvent(root, "dispatch_cycle", {nodes: cyc, size: cyc.length});
      ActionLogService.of().detail(`[监工] 派单依赖成环（${cyc.join("、")}）：这些派单互相等待，均不会启动，需人工修改树边`);
    }
    for (const id of f.orphans) {
      const row = rows.find((x) => String(x.id) === id);
      /*
       * 父节点是组号时不是孤儿：组无自己的派单行，位置由成员合成（见森林视图）。
       * 若不跳过，每个归属分组的派单每轮都会记录一条“父节点不在记录里”，掩盖真正的孤儿。
       */
      if (row && NodeRefRules.of().isGroupRef(String(row.parent ?? ""))) continue;
      const key = `orphan:${id}`;
      live.add(key);
      if (state.forestWarned.has(key)) continue;
      LedgerModel.of().recordEvent(root, "dispatch_parent_missing", {dispatch: id, parent: String(row?.parent ?? "")});
      ActionLogService.of().detail(`[监工] ${id} 的父节点不在记录里：按已满足处理并放行，顺序可能比原计划靠前`);
    }
    for (const key of [...state.forestWarned]) if (!live.has(key)) state.forestWarned.delete(key);
    for (const key of live) state.forestWarned.add(key);
  }

  /**
   * 多前置的孤儿前置补报：dispatchForest 仅识别单父边，多前置表现为根，这类失效不在 orphans 覆盖范围内。
   * 单父边与已在 orphans 的节点一并跳过，避免重复上报。
   */
  private reportMultiPrereqOrphans(
    root: string,
    rows: Dispatch[],
    f: ReturnType<DispatchTreeRules["dispatchForest"]>,
    live: Set<string>,
    out: (s: string) => void,
  ): void {
    const orphanSet = new Set(f.orphans);
    for (const r of rows) {
      if (r.status !== DISPATCH_STATUS.open) continue;
      if (orphanSet.has(String(r.id))) continue;
      if (PrerequisitesRules.of().prerequisitesOf(r).ids.length <= 1) continue;
      const missing = PrerequisitesRules.of().missingPrerequisites(r, rows);
      if (missing.length === 0) continue;
      const key = `missing:${r.id}:${missing.join(",")}`;
      live.add(key);
      if (state.forestWarned.has(key)) continue;
      LedgerModel.of().recordEvent(root, "dispatch_parent_missing", {
        dispatch: r.id,
        missing,
      });
      out(`[监工] ${r.id} 所依赖的前置 ${missing.join("、")} 不在记录里（可能已归档或记录已被修改）：依赖按已满足放行，顺序可能比原计划靠前`);
    }
  }
}
