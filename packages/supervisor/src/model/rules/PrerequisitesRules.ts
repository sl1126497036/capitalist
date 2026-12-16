/**
 * 前置判定与“同一件事”的身份规则：只判定下游能否放行，相关指纹与链路身份也在此定义。
 * 派单前置（`parent` / `after`）宽容到“同一件事的后续尝试完成即满足”；组前置（`G` 号）不宽容，
 * 整组结束才放行，判定在 `DependencyRules`。两条宽容规则均以“最后一次尝试”为准。
 */

import type {Dispatch} from "../record/DispatchReadsModel";
import {DISPATCH_STATUS, DispatchStatusModel} from "../record/DispatchStatusModel";
import {NodeRefRules} from "./NodeRefRules";

export class PrerequisitesRules {
  private static instance: PrerequisitesRules | null = null;

  static of(): PrerequisitesRules {
    return (PrerequisitesRules.instance ??= new PrerequisitesRules());
  }

  // 一个派单的父节点 id：`parent` 优先；旧记录中只有一个 `after` 项的按父节点处理。
  parentOf(d: { id?: string; parent?: string; after?: string[] }): string {
    const p = String(d.parent ?? "").trim();
    if (p) return p;
    const after = Array.isArray(d.after) ? d.after.map((x) => String(x ?? "").trim()).filter(Boolean) : [];
    if (after.length === 1 && after[0] !== "*") return after[0] as string;
    return "";
  }

  // 前置集合：父节点 + 遗留 `after` 里的多前置。`barrier` 表示带 `"*"`（等所有其他派单到终态）。
  prerequisitesOf(d: {
    id?: string;
    parent?: string;
    after?: string[];
  }): { ids: string[]; barrier: boolean } {
    const after = Array.isArray(d.after) ? d.after.map((x) => String(x ?? "").trim()).filter(Boolean) : [];
    const ids = [...new Set([PrerequisitesRules.of().parentOf(d), ...after.filter((x) => x !== "*")].filter(Boolean))];
    return {ids, barrier: after.includes("*")};
  }

  /**
   * 派单的前置中，哪些编号在记录中根本不存在（孤儿前置）。
   *
   * {@link dependenciesSettled} 对孤儿前置按“已满足”放行（等一个不存在的编号就是永久
   * 等待），但放行必须留痕：调度层每拍用该函数核对，有孤儿就记
   * `dispatch_parent_missing` 事件，否则记录被归档/重写之后，依赖静默失效，
   * 顺序出错也无从知晓是哪个派单、缺了哪个编号。
   */
  missingPrerequisites(
    d: { id: string; parent?: string; after?: string[] },
    rows: Dispatch[],
  ): string[] {
    const {ids} = PrerequisitesRules.of().prerequisitesOf(d);
    if (ids.length === 0) return [];
    const byId = new Set(rows.map((x) => String(x.id)));
    /*
     * 组号不是派单，不按“派单孤儿”计：组的缺失由组索引的 `dangling` 单独上报
     * （`group_missing`）。若合并统计，每个挂组的派单均会记一条误报的孤儿事件。
     */
    return ids.filter((id) => !NodeRefRules.of().isGroupRef(id) && !byId.has(id));
  }

  // 一条派生链的身份：同一件事的多次派单共用该身份。`lineage` 为空串时视同自身——
  // 将空串视为公共链会让所有缺字段的旧派单并成一件事，完成数、前置判定与重派识别全部错位。
  lineageOf(d: { id: unknown; lineage?: unknown }): string {
    return String(d.lineage || d.id);
  }

  /**
   * 一个派单的任务内容指纹：去除附件行、压平空白后的正文。
   *
   * 记录中同一任务会有多条记录（每次重派一条），这些记录仅 `action` 尾部可能被追加
   * 插话/验收清单。做归组（重建树）和派生链匹配均依据该指纹，两处必须使用同一规则。
   *
   * 正文为空时退回分片，再为空退回标题。
   */
  workKeyOf(d: { action?: string; title?: unknown; shard?: string }): string {
    const body = String(d.action ?? "")
      .split(/\r?\n/)
      .filter((line) => !/^\s*\[附件]/.test(line))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160);
    if (body) return body;
    const shard = String(d.shard ?? "").trim();
    if (shard) return `shard:${shard}`;
    return `title:${String(d.title ?? "").trim()}`;
  }

  // 两个派单是否同一份工作：正文指纹相同，或标题整条继承（重派路径会继承而来）。
  private sameWork(a: Dispatch, b: Dispatch): boolean {
    if (PrerequisitesRules.of().workKeyOf(a) === PrerequisitesRules.of().workKeyOf(b)) return true;
    const ta = String((a as { title?: unknown }).title ?? "").trim();
    const tb = String((b as { title?: unknown }).title ?? "").trim();
    return Boolean(ta) && ta === tb;
  }

  /**
   * 屏障规模：`after` 带 `"*"` 时，除自身外还有多少派单未到终态。
   *
   * 放行判定与界面说明共用同一处判定：`pendingPrerequisites` 只看 `alive` 是否为零，
   * 视图拿同一份计数说“还在等几个任务”。两边各写一遍，迟早出现“界面显示等待 3 个、
   * 调度却已放行”这种不一致的情况。
   *
   * `running` 是已领单且正在执行的，`queued` 是其余未结束的（排队、待裁决等），两者之和即 `alive`。
   */
  barrierOf(
    d: { id?: string; after?: string[] },
    rows: readonly Dispatch[],
  ): { barrier: boolean; alive: number; running: number; queued: number } {
    const {barrier} = PrerequisitesRules.of().prerequisitesOf(d);
    if (!barrier) return {barrier: false, alive: 0, running: 0, queued: 0};
    let running = 0;
    let queued = 0;
    for (const x of rows) {
      if (x.id === d.id) continue;
      const st = String(x.status ?? "");
      if (st === DISPATCH_STATUS.done || st === DISPATCH_STATUS.canceled || st === DISPATCH_STATUS.failed) continue;
      if (st === DISPATCH_STATUS.claimed) running += 1;
      else queued += 1;
    }
    return {barrier: true, alive: running + queued, running, queued};
  }

  /**
   * 列出尚未满足的前置（只看派单前置，组前置交给调用方）。
   *
   * 宽容规则落在“最后一次尝试”上：派生链与分片各取记录里最后一个派单，只有该次尝试结束才算满足。
   * 用户重派一个已验收的派单后，旧派单的 `done` 不能再让下游放行。
   *
   * @returns 未满足的前置 id；孤儿前置不计入，由 {@link missingPrerequisites} 单独上报。
   */
  pendingPrerequisites(
    d: { id: string; parent?: string; after?: string[] },
    rows: Dispatch[],
  ): string[] {
    const {ids} = PrerequisitesRules.of().prerequisitesOf(d);
    const pending: string[] = [];

    // 除自己以外还有存活的派单就继续等；全部到终态才轮到本派单。
    if (PrerequisitesRules.of().barrierOf(d, rows).alive > 0) pending.push("*");
    if (ids.length === 0) return pending;

    const settled = rows.filter((x) => DispatchStatusModel.of().isSettled(String(x.status)));
    // 派生链 -> 已完成的记录。判据是“同一任务的后续尝试”，不是“同一条链上任一条”。
    const settledByLineage = new Map<string, Dispatch[]>();
    for (const x of settled) {
      const k = PrerequisitesRules.of().lineageOf(x);
      const list = settledByLineage.get(k);
      if (list) list.push(x);
      else settledByLineage.set(k, [x]);
    }
    const settledShards = new Set(
      settled.filter((x) => String(x.shard ?? "").trim()).map((x) => String(x.shard)),
    );
    const byId = new Map(rows.map((x) => [String(x.id), x] as const));
    /*
     * 每件事、每个分片各自最后一次尝试。记录按追加顺序，后出现的记录就是最近一次派单。
     * 宽容规则（同链后续尝试完成、同分片已有完成的派单）必须落在这一次上：用户重派一个已验收的
     * 派单之后，旧派单的完成不能让下游提前放行。
     */
    const latestByLineage = new Map<string, Dispatch>();
    const latestByShard = new Map<string, Dispatch>();
    for (const x of rows) {
      latestByLineage.set(PrerequisitesRules.of().lineageOf(x), x);
      const shard = String(x.shard ?? "").trim();
      if (shard) latestByShard.set(shard, x);
    }
    // 最后一次尝试是否结束；查不到记录时按已结束处理（沿用孤儿放行规则）。
    const headSettled = (row: Dispatch | undefined): boolean => !row || DispatchStatusModel.of().isSettled(String(row.status ?? ""));

    for (const id of ids) {
      const ref = byId.get(id);
      if (!ref) continue; // 孤儿前置：放行并留痕，见上面的说明
      const refLineage = PrerequisitesRules.of().lineageOf(ref);
      if (DispatchStatusModel.of().isSettled(String(ref.status)) && headSettled(latestByLineage.get(refLineage))) continue;
      const refShard = String(ref.shard ?? "").trim();
      if (refShard !== "" && settledShards.has(refShard) && headSettled(latestByShard.get(refShard))) {
        continue;
      }
      if (
        settledByLineage.get(refLineage)?.some((x) => PrerequisitesRules.of().sameWork(x, ref)) &&
        headSettled(latestByLineage.get(refLineage))
      ) {
        continue;
      }
      pending.push(id);
    }
    return pending;
  }

  /**
   * 依赖判定：派单的前置是否均到终态。
   *
   * 判定逻辑在 {@link pendingPrerequisites}，此处为“无剩余前置”的简写；
   * 调度层与森林视图共用该判定。
   */
  dependenciesSettled(
    d: { id: string; parent?: string; after?: string[] },
    rows: Dispatch[],
  ): boolean {
    return PrerequisitesRules.of().pendingPrerequisites(d, rows).length === 0;
  }
}
