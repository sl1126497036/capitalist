// 树的形状规则：同一事项只留一个节点，边随节点调整。

import type {Dispatch} from "../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {PrerequisitesRules} from "../../model/rules/PrerequisitesRules";
import {TextUtils} from "../../kernel/util/TextUtils";

// 重派来源：被接替派单的派生链根，以及该派单的结束原因。
export interface RedispatchOrigin {
  from: string;
  reason: string;
}

// 一次归并的结果：保留的记录、被移除记录的接管者、重派来源（按保留节点的 id 索引）。
export interface MergeResult {
  rows: Dispatch[];
  repOf: Map<string, string>;
  originOf?: Map<string, RedispatchOrigin> | undefined;
}

// 归并规则：同一事项只留一个节点。先按 `lineage` 归并同支的多次尝试，再按 `supersedes`
// 归并重派记录，最后将指向被移除记录的父子边与 `after` 重定向到接管者。纯行变换，不读文件。
export class TreeShapeRules {
  private static instance: TreeShapeRules | null = null;

  static of(): TreeShapeRules {
    return (TreeShapeRules.instance ??= new TreeShapeRules());
  }

  private static readonly LIMITS = Object.freeze({maxReason: 120});

  // 失败原因摘要：优先取复盘理由，其次取记录备注。失败节点与重派来源共用同一摘要。
  failureReasonOf(d: Dispatch): string {
    const r = (d as unknown as Record<string, unknown>).retry_why;
    if (typeof r === "string" && r.trim()) return TextUtils.oneLine(r, TreeShapeRules.LIMITS.maxReason);
    return TextUtils.oneLine(String(d.note ?? ""), TreeShapeRules.LIMITS.maxReason);
  }

  // 同 lineage 的多次尝试归并为一条：保留终态最优的记录作为代表，其余移除，边重定向到代表。
  mergeAttempts(rows: Dispatch[]): MergeResult {
    const rank = (s: string): number => {
      if (s === DISPATCH_STATUS.done) return 4;
      if (s === DISPATCH_STATUS.canceled || s === DISPATCH_STATUS.reported || s === DISPATCH_STATUS.review) return 3;
      if (s === DISPATCH_STATUS.claimed) return 2;
      if (s === DISPATCH_STATUS.failed) return 1;
      return 2;
    };
    const groups = new Map<string, Dispatch[]>();
    for (const r of rows) {
      const key = String((r as unknown as Record<string, unknown>).lineage || r.id);
      const list = groups.get(key);
      if (list) list.push(r);
      else groups.set(key, [r]);
    }
    const repOf = new Map<string, string>();
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      let best = list[0] as Dispatch;
      for (const d of list) {
        const a = rank(String(best.status ?? ""));
        const b = rank(String(d.status ?? ""));
        if (b > a || (b === a && String(d.at ?? "") > String(best.at ?? ""))) best = d;
      }
      for (const d of list) {
        const id = String(d.id);
        if (id !== String(best.id)) repOf.set(id, String(best.id));
      }
    }
    if (repOf.size === 0) return {rows, repOf};
    return {rows: TreeShapeRules.of().remapEdges(rows, repOf), repOf};
  }

  /**
   * 接替合并：重派生成的是新派单，与原派单不共 `lineage`，仅通过 `supersedes` 指向原派单。
   * 同一事项只留最后一次尝试：接替派单接管被接替记录，旧派单不再单独成节点。
   * 仅认可记录中仍存在的关系；目标已归档或清除时跳过，不作推断。
   */
  mergeSuperseded(rows: Dispatch[], lineageRepOf: Map<string, string>): MergeResult {
    const byId = new Map(rows.map((r) => [String(r.id), r] as const));
    const up = new Map<string, string>();
    // 手工修改记录可能将接替关系写成环：沿链遍历一周即停止，避免死循环。
    const find = (x: string): string => {
      let cur = x;
      for (let i = 0; i <= rows.length && up.has(cur) && up.get(cur) !== cur; i += 1) cur = up.get(cur) as string;
      if (cur !== x) up.set(x, cur);
      return cur;
    };
    for (const r of rows) {
      const sup = String((r as { supersedes?: unknown }).supersedes ?? "").trim();
      if (!sup) continue;
      // 被接替的记录可能已被 lineage 归并移除，先落到所在支的代表上。
      const target = lineageRepOf.get(sup) ?? sup;
      if (!byId.has(target)) continue;
      const from = find(target);
      const to = find(String(r.id));
      if (from !== to) up.set(from, to);
    }
    const repOf = new Map<string, string>();
    for (const r of rows) {
      const id = String(r.id);
      const rep = find(id);
      if (rep !== id) repOf.set(id, rep);
    }
    if (repOf.size === 0) return {rows, repOf};
    const originOf = TreeShapeRules.of().originOf(rows, lineageRepOf, byId, repOf);
    return {rows: TreeShapeRules.of().remapEdges(rows, repOf), repOf, originOf};
  }

  /**
   * 接替来源：每个接替派单记一条最早被接替的派单，卡面上据此写“重派自 #xx”。
   * 记录按写入先后排列，一条重派链只保留首次命中：`10-1 -> 26-1 -> 33-1` 显示 #10-1。
   */
  private originOf(
    rows: Dispatch[],
    lineageRepOf: Map<string, string>,
    byId: Map<string, Dispatch>,
    repOf: Map<string, string>,
  ): Map<string, RedispatchOrigin> {
    const out = new Map<string, RedispatchOrigin>();
    for (const r of rows) {
      const sup = String((r as { supersedes?: unknown }).supersedes ?? "").trim();
      if (!sup) continue;
      const rep = repOf.get(String(r.id)) ?? String(r.id);
      if (out.has(rep)) continue;
      const targetRow = byId.get(lineageRepOf.get(sup) ?? sup);
      if (!targetRow) continue;
      out.set(rep, {
        from: PrerequisitesRules.of().lineageOf(targetRow),
        reason: TreeShapeRules.of().failureReasonOf(targetRow),
      });
    }
    return out;
  }

  /**
   * 重派后修边：被接替的派单不进树，指向原派单的父子边与 `after` 都落到接替派单上。
   * 边未变时原样返回记录，避免为了一次归并复制整批记录。
   */
  private remapEdges(rows: Dispatch[], repOf: Map<string, string>): Dispatch[] {
    const mapId = (v: string): string => {
      let cur = v;
      for (let i = 0; i <= rows.length && repOf.has(cur); i += 1) cur = repOf.get(cur) as string;
      return cur;
    };
    return rows
      .filter((r) => !repOf.has(String(r.id)))
      .map((r) => {
        const parent = String(r.parent ?? "");
        const after = Array.isArray(r.after) ? r.after.map((x) => mapId(String(x))) : r.after;
        const nextParent = parent ? mapId(parent) : parent;
        const changed = nextParent !== parent || JSON.stringify(after) !== JSON.stringify(r.after);
        return changed ? ({...r, parent: nextParent, after} as Dispatch) : r;
      });
  }

  // 两步归并合成一次：先归并同 lineage 的多次尝试，再按 supersedes 归并重派记录。
  mergeChains(rows: Dispatch[]): MergeResult {
    const lineage = TreeShapeRules.of().mergeAttempts(rows);
    const superseded = TreeShapeRules.of().mergeSuperseded(lineage.rows, lineage.repOf);
    // 被 lineage 移除的记录应映射到最终代表，不能停在中间环节。
    const repOf = new Map<string, string>();
    for (const [id, rep] of lineage.repOf) repOf.set(id, superseded.repOf.get(rep) ?? rep);
    for (const [id, rep] of superseded.repOf) repOf.set(id, rep);
    return {rows: superseded.rows, repOf, originOf: superseded.originOf};
  }
}
