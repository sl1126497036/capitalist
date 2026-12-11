// 组叠加：将分组变成树上的一个节点。

import type {Dispatch} from "../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {PrerequisitesRules} from "../../model/rules/PrerequisitesRules";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
import type {GroupIndex, GroupsModel} from "../../model/record/GroupsModel";
import type {GroupState, GroupStatus} from "../../model/rules/GroupGraphRules";
import type {DispatchTreeRules} from "../../model/rules/DispatchTreeRules";

/**
 * 组节点在视图里的派生信息。
 *
 * 组成员不计入子派单数：成员是组的组成部分，界面上以“组内完成 n/m”表达；若计入子派单数，会与成员数重复统计。
 */
export interface GroupBadge {
  done: number;
  total: number;
  broken: string;
  downstream: number;
}

// 叠加结果：三个按节点 id 索引的旁表，供树的遍历使用。
export interface ForestOverlay {
  groupOf: Map<string, GroupBadge>;
  edgeOf: Map<string, "member" | "after">;
  parentViewOf: Map<string, string>;
}

// 叠加所需的全部输入：树里的行、索引、组记录与归并结果。
export interface GroupOverlayInput {
  rows: Dispatch[];
  byId: Map<string, Dispatch>;
  seqOf: Map<string, number>;
  forest: ReturnType<DispatchTreeRules["dispatchForest"]>;
  groups: ReturnType<GroupsModel["readGroups"]>;
  gidx: GroupIndex;
  // 组号 -> 按组记录判定的组状态；树里归并过的行不参与重算。
  groupStatus: Map<string, GroupStatus | null>;
  // 记录 id -> 归并后的代表 id。成员与断链来源均要先落到代表上。
  repOf: Map<string, string>;
}

type OverlayCtx = {
  rows: Dispatch[];
  byId: Map<string, Dispatch>;
  seqOf: Map<string, number>;
  gidx: GroupIndex;
  forest: ReturnType<DispatchTreeRules["dispatchForest"]>;
  // 组号 -> 按组记录判定的组状态；树里归并过的行不参与重算。
  groupStatus: Map<string, GroupStatus | null>;
  // 记录 id -> 归并后的代表 id。成员与断链来源均要先落到代表上。
  repOf: Map<string, string>;
  groupOf: Map<string, GroupBadge>;
  edgeOf: Map<string, "member" | "after">;
  parentViewOf: Map<string, string>;
  rootSet: Set<string>;
  orphanSet: Set<string>;
};

/**
 * 将组叠到派单森林上：为组构造一条虚拟行并入 `byId`，再将成员从原父节点移除，改挂到组节点下。
 * 组在树上占一个节点，成员与挂组的派单均为该节点的子节点；组的状态由成员派生，
 * 映射成派单状态后交由同一套展示规则处理，断链因此沿组向下传递，无需第二套阻断逻辑。
 */
export class GroupOverlayView {
  private static instance: GroupOverlayView | null = null;

  static of(): GroupOverlayView {
    return (GroupOverlayView.instance ??= new GroupOverlayView());
  }

  private static readonly GROUP_STATUS: Record<GroupState, string> = {
    queued: DISPATCH_STATUS.open,
    waiting: DISPATCH_STATUS.open,
    running: DISPATCH_STATUS.claimed,
    review: DISPATCH_STATUS.reported,
    done: DISPATCH_STATUS.done,
    blocked: DISPATCH_STATUS.failed,
    canceled: DISPATCH_STATUS.canceled,
  };

  applyGroupOverlay(input: GroupOverlayInput): ForestOverlay {
    const c: OverlayCtx = {
      rows: input.rows,
      byId: input.byId,
      seqOf: input.seqOf,
      gidx: input.gidx,
      forest: input.forest,
      groupStatus: input.groupStatus,
      repOf: input.repOf,
      groupOf: new Map(),
      edgeOf: new Map(),
      parentViewOf: new Map(),
      rootSet: new Set(input.forest.roots),
      orphanSet: new Set(input.forest.orphans),
    };
    input.groups.forEach((g, gi) => GroupOverlayView.of().attachGroup(g, gi, c));
    input.forest.roots = [...c.rootSet];
    input.forest.orphans = [...c.orphanSet];
    return {groupOf: c.groupOf, edgeOf: c.edgeOf, parentViewOf: c.parentViewOf};
  }

  private attachGroup(g: ReturnType<GroupsModel["readGroups"]>[number], gi: number, c: OverlayCtx): void {
    // 组状态取自组记录的原始数据：与调度共用同一判定，不依据树里归并后的行重算，否则会漏算事项。
    const st = c.groupStatus.get(g.id);
    if (!st) return;
    // 成员按归并结果落到代表上并去重：被接替、被同链归并的记录不再分别占用成员名额。
    const members = [
      ...new Set((c.gidx.members.get(g.id) ?? []).map((m) => c.repOf.get(m) ?? m)),
    ].filter((m) => c.byId.has(m));
    // 挂在该组上的下游：`parent` 指向组号（归一后比较，`#G01` 与 `G1` 视为同一组号）。
    const attached = c.rows.filter((d) => IdFormatUtils.of().normalizeGroupId(PrerequisitesRules.of().parentOf(d)) === g.id).map((d) => String(d.id));
    const broken = st.brokenAt ? (c.repOf.get(st.brokenAt) ?? st.brokenAt) : "";
    c.groupOf.set(g.id, {done: st.done, total: st.total, broken, downstream: attached.length});
    const parent = members
      .map((m) => c.byId.get(m))
      .map((d) => (d ? PrerequisitesRules.of().parentOf(d) : ""))
      .find((p) => p) ?? "";

    c.byId.set(g.id, {
      id: g.id,
      at: g.at,
      shard: "",
      title: g.title,
      action: "",
      status: GroupOverlayView.GROUP_STATUS[st.state],
      ...(parent ? {parent} : {}),
    } as Dispatch);
    c.seqOf.set(g.id, c.rows.length + gi);
    c.parentViewOf.set(g.id, parent);

    // 移除成员的原始父边：成员在树上只出现在组节点下，不再同时挂在其原上游。
    for (const m of members) {
      const md = c.byId.get(m);
      const mp = md ? PrerequisitesRules.of().parentOf(md) : "";
      if (mp && c.forest.children[mp]) c.forest.children[mp] = c.forest.children[mp].filter((x) => x !== m);
      c.rootSet.delete(m);
      c.orphanSet.delete(m);
      c.edgeOf.set(m, "member");
      c.parentViewOf.set(m, g.id);
    }
    for (const a of attached) {
      c.rootSet.delete(a);
      c.orphanSet.delete(a);
      c.edgeOf.set(a, "after");
      c.parentViewOf.set(a, g.id);
    }
    c.forest.children[g.id] = [...members, ...attached];

    if (parent && parent !== g.id) {
      (c.forest.children[parent] ??= []).push(g.id);
      c.rootSet.delete(g.id);
    } else {
      c.rootSet.add(g.id);
    }
  }
}
