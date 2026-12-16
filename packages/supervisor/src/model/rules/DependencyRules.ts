/** 前置判定的唯一实现：一个派单等待哪些前置、尚缺哪些。派单前置（`parent` / `after` 的派单 id）沿用宽容规则——
 *  同 lineage 后续尝试完成、或同分片已有完成的派单即视为满足；组前置（`G` 号）交给 `groupSettled`，整组结束才放行。
 *  两组规则不能混用：组里「有一份完成」不等于「整组完成」。本模块只判定，不读取磁盘。 */

import {PrerequisitesRules} from "./PrerequisitesRules";
import {Dispatch} from "../record/DispatchReadsModel";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
import {NodeRefRules} from "./NodeRefRules";
import {IdMapModel} from "../record/IdMapModel";
import type {GroupIndex} from "../record/GroupsModel";
import {GroupGraphRules} from "./GroupGraphRules";


// 一个派单的前置拆分结果：哪些是派单前置、哪些是组前置、是否需要等待所有其他派单。
export interface SplitPrerequisites {
  // 派单 id（已排除组号）。
  dispatchIds: string[];
  // 组号（大写）。
  groupIds: string[];
  // `after` 里带 `"*"`：等所有其他派单到终态。
  barrier: boolean;
}

export class DependencyRules {
  private static instance: DependencyRules | null = null;

  static of(): DependencyRules {
    return (DependencyRules.instance ??= new DependencyRules());
  }

  // 将一个派单的前置拆成派单与组两类。
  splitPrerequisites(d: { id?: string; parent?: string; after?: string[] }): SplitPrerequisites {
    const {ids, barrier} = PrerequisitesRules.of().prerequisitesOf(d);
    const dispatchIds: string[] = [];
    const groupIds: string[] = [];
    for (const id of ids) {
      const gid = NodeRefRules.of().isGroupRef(id) ? IdFormatUtils.of().normalizeGroupId(id) : "";
      if (gid) groupIds.push(gid);
      else dispatchIds.push(id);
    }
    return {dispatchIds, groupIds, barrier};
  }

  /**
   * 组边覆盖其成员边：同一个派单同时挂着组与组内成员时，只按组计一次。
   *
   * 组边是整批前置的概括，成员边是其中一条。已挂组却仍保留指向成员的 `after`
   * 会让同一批前置被重复计算：界面只报成员号，组取消后仍会被成员边阻塞。
   */
  private coveredByGroups(groupIds: readonly string[], idx: GroupIndex | undefined): Set<string> {
    const out = new Set<string>();
    if (!idx) return out;
    for (const gid of groupIds) {
      for (const m of idx.members.get(gid) ?? []) out.add(String(m));
      // 组号本身也常被重复写进 `after`，与 `parent` 指向同一个组，同样去重。
      out.add(gid);
    }
    return out;
  }

  /**
   * 列出尚未满足的前置。
   *
   * 返回值里组号原样给出（`G1`），供界面显示“等待 #G1”。顺序固定：
   * 先组后派单，各自保持声明顺序。界面取第一个未满足项作为卡点，顺序必须稳定；
   * 组比单条成员更能说明“整组未完成”，故排在前面。
   *
   * 指向已声明组的成员的派单前置不再单独计入：组边已覆盖这批前置，避免同一批前置被重复计算。
   *
   * `skipBarrier` 只给“立即执行”用：用户点确认就是明确要求越过 `"*"` 屏障先行执行。
   * 具名前置与组前置照旧生效，插队不等于无视依赖。
   */
  pendingOf(
    d: { id: string; parent?: string; after?: string[] },
    rows: readonly Dispatch[],
    idx?: GroupIndex | undefined,
    opts?: { skipBarrier?: boolean } | undefined,
  ): string[] {
    const {dispatchIds, groupIds, barrier} = DependencyRules.of().splitPrerequisites(d);
    const pending: string[] = [];

    if (groupIds.length > 0 && idx) {
      for (const gid of groupIds) {
        if (!GroupGraphRules.of().groupSettled(gid, rows, idx).settled) pending.push(gid);
      }
    } else if (groupIds.length > 0 && !idx) {
      /*
       * 无组索引时，既不视为满足，也不视为不满足：记入结果，由调用方决定如何上报。
       * 调度层一律传索引；命令行只读视图缺索引说明组记录缺失，应显式提示该组状态未知。
       */
      pending.push(...groupIds);
    }

    // 缺索引时查不到成员，无法去重，按原样逐条判定。
    const covered = DependencyRules.of().coveredByGroups(groupIds, idx);
    const ownDispatchIds = dispatchIds.filter((id) => !covered.has(id));

    if (ownDispatchIds.length > 0 || barrier) {
      /*
       * 交给原判定：将拆出的派单前置重新装成 `after`，不传 `parent`，
       * 因为 `parent` 可能正是组号。只有一个派单前置时 `parentOf` 会将其视为父节点，
       * 但原判定内部走的是 `prerequisitesOf`，两条路径结果相同。
       */
      const view = {
        id: d.id,
        ...(barrier ? {after: ["*", ...ownDispatchIds]} : {after: ownDispatchIds}),
      };
      const rest = PrerequisitesRules.of().pendingPrerequisites(view, rows as Dispatch[]);
      pending.push(...(opts?.skipBarrier ? rest.filter((id) => id !== "*") : rest));
    }

    return pending;
  }

  // 前置是否全部满足。`pendingOf` 为空的简写，调度与视图共用。
  isReady(
    d: { id: string; parent?: string; after?: string[] },
    rows: readonly Dispatch[],
    idx?: GroupIndex | undefined,
    opts?: { skipBarrier?: boolean } | undefined,
  ): boolean {
    return DependencyRules.of().pendingOf(d, rows, idx, opts).length === 0;
  }

  // 第一个未满足的前置；`"*"` 屏障不是具体节点，跳过。无则空串。
  firstBlocker(
    d: { id: string; parent?: string; after?: string[] },
    rows: readonly Dispatch[],
    idx?: GroupIndex | undefined,
  ): string {
    return DependencyRules.of().pendingOf(d, rows, idx).find((id) => id !== "*") ?? "";
  }

  /**
   * 多个散列派单前置都未完成时，一共还在等几项（含首个卡点），供界面显示“等待 #26 等 8 项”。
   *
   * 只统计派单前置，以下情形返回 0，由界面沿用各自文案：
   * - 不足两个未满足的具名前置：单项直接显示“等待 #N”；
   * - 首个未满足项是组：组按“整组 + 组内首个未完成成员”展示，不与散列派单混计；
   * - 只剩 `"*"` 屏障：屏障另有存活任务计数。
   *
   * 不返回逐项编号：队列行只需要稳定的总量，剩余清单在任务森林与详情中查看。
   */
  waitCountOf(
    d: { id: string; parent?: string; after?: string[] },
    rows: readonly Dispatch[],
    idx?: GroupIndex | undefined,
  ): number {
    const named = DependencyRules.of()
      .pendingOf(d, rows, idx)
      .filter((id) => id !== "*");
    if (named.length < 2) return 0;
    const first = named[0] ?? "";
    if (!first || NodeRefRules.of().isGroupRef(first)) return 0;
    return named.length;
  }

  // 前置列表归一：去空白与空项。缺字段与空列表等价。
  private normalizeAfter(after: unknown): string[] {
    return (Array.isArray(after) ? after : []).map((x) => String(x ?? "").trim()).filter((x) => x !== "");
  }

  // 两份前置列表是否一致。
  sameAfter(cur: unknown, next: readonly string[]): boolean {
    const was = DependencyRules.of().normalizeAfter(cur);
    return was.length === next.length && was.every((x, i) => x === next[i]);
  }

  /**
   * 改挂之后应保留的遗留前置：旧父与其所在组的成员均不再单独计入新父边。
   * `parent` 与遗留 `after` 表达同一条边，只写 `parent` 不清 `after`，派单会继续等待旧父节点。
   */
  remainingAfter(
    d: { after?: string[] },
    from: string,
    covered: ReadonlySet<string>,
    idx: GroupIndex | undefined,
  ): string[] {
    const dropped = new Set(covered);
    if (from) {
      dropped.add(from);
      const oldGroup = IdFormatUtils.of().normalizeGroupId(from);
      if (idx && oldGroup && idx.byId.has(oldGroup)) {
        for (const m of idx.members.get(oldGroup) ?? []) dropped.add(String(m));
      }
    }
    return DependencyRules.of().normalizeAfter(d.after).filter((x) => !dropped.has(x));
  }
}
