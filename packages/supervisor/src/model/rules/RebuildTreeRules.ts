/**
 * 任务树重建模型：按派单与分组现状计算 close/reopen/keep 处置计划。
 *
 * 只接收数据并返回计划，不解析命令行参数、不写 HTTP 响应。
 */

import {DispatchTreeRules} from "./DispatchTreeRules";
import {DispatchReadsModel, Dispatch} from "../record/DispatchReadsModel";
import {PrerequisitesRules} from "./GroupGraphRules";
import {DISPATCH_STATUS, DispatchStatusModel} from "../record/DispatchStatusModel";
import {DispatchActorModel} from "../record/DispatchActorModel";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
import {IdMapModel} from "../record/IdMapModel";


// 重建对一行记录的动作：取消（并入代表派单或已有完工记录）、重开排队、保留不动。
export type RebuildAction = "cancel" | "reopen" | "keep";


export interface RebuildItem {
  id: string;
  action: RebuildAction;
  title: string;
  status: string;
  // 供人阅读的处置理由，会写进记录 `note`。
  reason: string;
  // 重建后挂的父节点（仅 reopen / keep 有值）。
  parent: string;
  parentReason: string;
  /**
   * 这条处置是否真的会改记录。
   *
   * “重复执行不做任何改动”要能成立：幂等的前提是计划能分清“该关但已经关了”
   * 与“该关尚未关”。`stats.close` / `stats.reopen` 只统计处于 pending 的，
   * 命令行据此输出“无需改动的行”。
   */
  pending: boolean;
}


export interface RebuildCluster {
  // 组标签：标题或正文前 40 字。
  label: string;
  members: string[];
  // 组内已完工的代表派单；空串表示整组未完成。
  settledBy: string;
  // 未完成时选出的代表（最近一个）；已完成时为空。
  representative: string;
}


export interface RebuildEdge {
  // 子组代表派单；父组已完成时为空。
  child: string;
  // 父组代表派单；父组已完成时为空。
  parent: string;
  // 这条边的来源记录与字段，供人工核对。
  why: string;
}


export interface RebuildPlan {
  root: string;
  clusters: RebuildCluster[];
  items: RebuildItem[];
  edges: RebuildEdge[];
  stats: {
    total: number;
    inFlight: number;
    settled: number;
    cancel: number;
    reopen: number;
    keep: number;
    // 重建后有几棵树（每个未完工的根算一棵）。
    trees: number;
  };
  warnings: string[];
}


export interface FlatCheck {
  // 未完工的派单是否均无父边，记录为平铺结构而非树。
  flat: boolean;
  // 未完工的派单数。
  inFlight: number;
}

export class RebuildTreeRules {
  private static instance: RebuildTreeRules | null = null;

  static of(): RebuildTreeRules {
    return (RebuildTreeRules.instance ??= new RebuildTreeRules());
  }

  private labelOf(d: Dispatch): string {
    const t = String((d as { title?: unknown }).title ?? "").trim();
    return (t || PrerequisitesRules.of().workKeyOf(d)).slice(0, 40);
  }

  /**
   * 读记录，产出重建计划。纯读，不改盘。
   *
   * 分两步是刻意的：先确定需要关闭、重开和连边的记录，再决定是否写入磁盘。
   * `capitalist tree rebuild --dry` 打印的就是这份计划。
   */
  /**
   * 归并成簇：同一件事（工作键 + 分组）算一簇。
   * 键必须带分组，否则另一组成员表会少一名，可能提前放行下游。
   */
  private clusterOf(rows: readonly Dispatch[]): {
    clusters: RebuildCluster[];
    groupOf: Map<string, number>;
    byId: Map<string, Dispatch>;
  } {
    const byId = new Map(rows.map((d) => [String(d.id), d] as const));
    const byKey = new Map<string, Dispatch[]>();
    for (const d of rows) {
      /*
       * 归并键带上分组：同一件事若分属两个组，不能合并为一条。
       * 合并后只有一个代表留在记录里，另一个组的成员表就会少一名成员，
       * 而组的完成条件是“全体完成”。少算一名就可能提前放行下游。
       */
      const gid = IdFormatUtils.of().normalizeGroupId((d as { group?: unknown }).group);
      const k = `${PrerequisitesRules.of().workKeyOf(d)}\u0000${gid}`;
      const list = byKey.get(k);
      if (list) list.push(d);
      else byKey.set(k, [d]);
    }

    const clusters: RebuildCluster[] = [];
    const groupOf = new Map<string, number>();

    for (const [key, members] of byKey) {
      const settled = members.filter((d) => DispatchStatusModel.of().isCompletionOf(d));
      const settledBy = settled.length
        ? settled
          .slice()
          .sort((a, b) => String(a.done_at ?? a.at ?? "").localeCompare(String(b.done_at ?? b.at ?? "")))[0]!.id
        : "";
      // 用户取消的派单不进入代表项：重建只能处理系统取消与未结束的派单。
      const pickable = members.filter((d) => !DispatchActorModel.of().isUserCanceled(d));
      const representative = settledBy || pickable.length === 0 ? "" : String(pickable[pickable.length - 1]!.id);
      const idx = clusters.length;
      clusters.push({
        label: RebuildTreeRules.of().labelOf(members[0]!),
        members: members.map((d) => String(d.id)),
        settledBy,
        representative,
      });
      for (const d of members) groupOf.set(String(d.id), idx);
      void key;
    }
    return {clusters, groupOf, byId};
  }

  // 原始依赖边：记录上写的前置指向另一簇时成立；同簇与自环不计为边，重复的只保留一条。
  private rawEdgesOf(
    rows: readonly Dispatch[],
    groupOf: Map<string, number>,
  ): Array<{ from: number; to: number; why: string }> {
    const seenEdge = new Set<string>();
    const rawEdges: Array<{ from: number; to: number; why: string }> = [];
    for (const d of rows) {
      const id = String(d.id);
      const from = groupOf.get(id);
      if (from === undefined) continue;
      const after = Array.isArray(d.after) ? d.after.filter((x) => x !== "*") : [];
      const targets = [PrerequisitesRules.of().parentOf(d), ...after].map((x) => String(x ?? "").trim()).filter(Boolean);
      for (const t of targets) {
        const to = groupOf.get(t);
        if (to === undefined || to === from) continue;
        const key = `${from}->${to}`;
        if (seenEdge.has(key)) continue;
        seenEdge.add(key);
        rawEdges.push({from, to, why: `${id} 的记录中前置为 ${t}`});
      }
    }
    return rawEdges;
  }

  // 逐单给出重建动作：完工的保留记录、同一件事只保留一条代表、其余并入或关闭。
  private itemsOf(rows: readonly Dispatch[], clusters: RebuildCluster[], groupOf: Map<string, number>): RebuildItem[] {
    const items: RebuildItem[] = [];
    for (const d of rows) {
      const status = String(d.status);
      const g = clusters[groupOf.get(String(d.id))!]!;
      if (g.settledBy) items.push(...RebuildTreeRules.of().settledItemOf(d, status, g.settledBy));
      else items.push(...RebuildTreeRules.of().pickedItemOf(d, status, g.representative));
    }
    return items;
  }

  // 已完工组中的一个派单：完工记录与既成事实均保留，只关闭失败或进行中的残留。
  private settledItemOf(d: Dispatch, status: string, settledBy: string): RebuildItem[] {
    const keep = (reason: string): RebuildItem[] => [
      {
        id: String(d.id),
        action: "keep",
        title: RebuildTreeRules.of().labelOf(d),
        status,
        reason,
        parent: "",
        parentReason: "",
        pending: false
      },
    ];
    if (String(d.id) === settledBy) return keep("这件事的完工记录，保留");
    if (DispatchStatusModel.of().isSettled(status)) return keep("同一件事的另一条完工记录，保留");
    return [
      {
        id: String(d.id),
        action: "cancel",
        title: RebuildTreeRules.of().labelOf(d),
        status,
        reason: `同一件事已完成于 ${settledBy}`,
        parent: "",
        parentReason: "",
        pending: false,
      },
    ];
  }

  // 未完工组中的一个派单：代表派单重开排队，其余并入代表派单。
  private pickedItemOf(d: Dispatch, status: string, representative: string): RebuildItem[] {
    const base = {
      id: String(d.id),
      title: RebuildTreeRules.of().labelOf(d),
      status,
      parent: "",
      parentReason: "",
      pending: false
    };
    if (String(d.id) === representative) {
      return [{...base, action: "reopen", reason: "这件事尚未完成，作为代表重新排队"}];
    }
    return [{...base, action: "cancel", reason: `并入代表单 ${representative}（同一件事只保留一条待办）`}];
  }

  // 将簇间边落到代表派单上：父组已完成时不连边，子组已完成时不保留边。
  private edgesOf(
    rawEdges: Array<{ from: number; to: number; why: string }>,
    clusters: RebuildCluster[],
    items: RebuildItem[],
    warnings: string[],
  ): RebuildEdge[] {
    const edges: RebuildEdge[] = [];
    for (const re of rawEdges) {
      const childRep = clusters[re.from]!.representative;
      const parentRep = clusters[re.to]!.representative;
      if (childRep && parentRep) {
        const it = items.find((x) => x.id === childRep)!;
        it.parent = parentRep;
        it.parentReason = `重建：${re.why}`;
        edges.push({child: childRep, parent: parentRep, why: re.why});
        continue;
      }
      if (childRep && !parentRep) {
        // 父组已完成：完成的派单不进树，子派单按根处理并附说明。
        edges.push({
          child: childRep,
          parent: "",
          why: `${re.why}；但父组已完成（${clusters[re.to]!.settledBy}），按根处理`
        });
        warnings.push(`${childRep} 原本挂在已完工的 ${clusters[re.to]!.settledBy} 上：不连边（完成的派单不进树），按根处理`);
        continue;
      }
      edges.push({child: "", parent: parentRep, why: `${re.why}；子组已完成，边不保留`});
    }
    return edges;
  }

  // 用重建后的关系构造一次森林：环上的边全部放弃并退回为根，否则下游会一直等待。
  private dropCycles(
    items: RebuildItem[],
    clusters: RebuildCluster[],
    byId: Map<string, Dispatch>,
    warnings: string[],
  ): void {
    const live = clusters.filter((g) => g.representative);
    const fake: Dispatch[] = live.map((g) => {
      const it = items.find((x) => x.id === g.representative)!;
      const row = {...byId.get(g.representative)!} as Record<string, unknown>;
      delete row.after;
      if (it.parent) row.parent = it.parent;
      else delete row.parent;
      return row as unknown as Dispatch;
    });
    const forest = DispatchTreeRules.of().dispatchForest(fake);
    for (const cyc of forest.cycles) {
      warnings.push(`重建会产生环（${cyc.join(" - ")}）：已放弃这些边，保持为根`);
      for (const id of cyc) {
        const it = items.find((x) => x.id === id);
        if (it) {
          it.parent = "";
          it.parentReason = "";
        }
      }
    }
  }

  // 每个派单是否需要跟进：已完工的关闭派单不再待办，代表派单按状态与父节点变化决定。
  private markPending(items: RebuildItem[], byId: Map<string, Dispatch>): void {
    for (const it of items) {
      const cur = byId.get(it.id);
      if (!cur) continue;
      if (it.action === "cancel") {
        it.pending = !DispatchStatusModel.of().isSettled(it.status);
      } else if (it.action === "reopen") {
        const curRow = cur as { parent?: unknown; retry_verdict?: unknown };
        // 待裁决派单的状态不随重建改变，pending 按同一规则计算。
        const inReview = it.status === DISPATCH_STATUS.reported || it.status === DISPATCH_STATUS.review;
        it.pending =
          !inReview &&
          (it.status !== DISPATCH_STATUS.open ||
            String(curRow.retry_verdict ?? "") === "give_up" ||
            String(curRow.parent ?? "") !== it.parent);
      }
    }
  }

  // 重建计划的计数：总数、进行中、已结束，以及取消、重开、保留与生成的树的数量。
  private statsOf(rows: readonly Dispatch[], items: RebuildItem[], trees: number): RebuildPlan["stats"] {
    return {
      total: rows.length,
      inFlight: rows.filter(
        (d) =>
          d.status === DISPATCH_STATUS.open ||
          d.status === DISPATCH_STATUS.claimed ||
          d.status === DISPATCH_STATUS.review,
      ).length,
      settled: rows.filter((d) => DispatchStatusModel.of().isSettled(String(d.status))).length,
      cancel: items.filter((x) => x.action === "cancel" && x.pending).length,
      reopen: items.filter((x) => x.action === "reopen" && x.pending).length,
      keep: items.filter((x) => x.action === "keep").length,
      trees,
    };
  }

  /**
   * 重建派单树：将记录按“同一件事只保留一条待办”重新归并，给出每个派单的处置与新树边。
   *
   * 只产出计划、不写入磁盘：调用方先展示再决定是否执行。
   */
  planRebuild(root: string): RebuildPlan {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const warnings: string[] = [];
    const {clusters, groupOf, byId} = RebuildTreeRules.of().clusterOf(rows);
    const rawEdges = RebuildTreeRules.of().rawEdgesOf(rows, groupOf);
    const items = RebuildTreeRules.of().itemsOf(rows, clusters, groupOf);
    const edges = RebuildTreeRules.of().edgesOf(rawEdges, clusters, items, warnings);
    RebuildTreeRules.of().dropCycles(items, clusters, byId, warnings);
    RebuildTreeRules.of().markPending(items, byId);
    const roots = items.filter((x) => x.action === "reopen" && !x.parent);
    return {root, clusters, items, edges, stats: RebuildTreeRules.of().statsOf(rows, items, roots.length), warnings};
  }

  // 判断记录是否为平铺结构：未完工派单超过 1 个，且每一个均无父节点。
  looksFlat(root: string): FlatCheck {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const live = rows.filter((d) => DispatchStatusModel.of().isStructureLive(String(d.status)));
    return {flat: live.length > 1 && live.every((d) => !PrerequisitesRules.of().parentOf(d)), inFlight: live.length};
  }
}
