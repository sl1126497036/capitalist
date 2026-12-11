/** 树结构的四条改动：收进/移出组、改挂父节点、取消组、插入节点。每条均是「读全量 → 校验能否成立 → 计算需要修改的行 → 一次整表写」，
 *  校验与顺序在这里，落盘在 `TreeOpsModel` 的 `patchTree`。一次调用只写一次盘，中途失败整批拒绝，不留残缺的树。 */


import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
import {PrerequisitesRules, GroupGraphRules} from "../../model/rules/GroupGraphRules";
import {DispatchReadsModel, Dispatch} from "../../model/record/DispatchReadsModel";
import {ACTOR, DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {TasksModel} from "../../model/record/TasksModel";
import {IdMapModel} from "../../model/record/IdMapModel";
import {GROUP_RECORD_STATE, type GroupIndex, GroupsModel} from "../../model/record/GroupsModel";
import {GroupOpsModel} from "../../model/dispatch/GroupOpsModel";
import {DependencyRules} from "../../model/rules/DependencyRules";
import {TreeOpsModel, type TreePatch} from "../../model/dispatch/TreeOpsModel";


// 一次结构变更的结果。`changed` 是实际修改了字段的派单 id。
export interface TreeChangeResult {
  ok: boolean;
  changed: string[];
  // 原本就在目标位置、本次未改动的派单 id。仅改挂时填写。
  unchanged?: string[];
  // 逐条拒绝原因。非空时 `ok` 为 false，且记录未改动。
  errors: Array<{ id: string; reason: string }>;
}


// 插入位置：插在锚点之前，或之后（之后＝锚点原有下游之前）。
export type InsertWhere = "before" | "after";


// 插入时进行中节点的处置。
export type InsertMode = "halt" | "keep" | "drop";


export interface InsertOptions {
  // 已建好的新派单 id。插入需改挂锚点，因此新派单必须已存在。
  newId: string;
  // 锚点：派单 id 或组号。
  anchor: string;
  where: InsertWhere;
  // 默认 `halt`：进行中节点退回重做。
  mode?: InsertMode | undefined;
}


// 插入结果。`stopDispatches` 是退回或作废的进行中的派单，调用方负责结束这些派单的进程。
export interface InsertResult extends TreeChangeResult {
  stopDispatches: string[];
}


// 进行中状态：这些节点正由某个进程处理，插入会改动这些节点的上游。
const IN_FLIGHT = new Set<string>([DISPATCH_STATUS.claimed, DISPATCH_STATUS.reported, DISPATCH_STATUS.review]);

export class LoopTreeService {
  private static instance: LoopTreeService | null = null;

  static of(): LoopTreeService {
    return (LoopTreeService.instance ??= new LoopTreeService());
  }

  private fail(errors: TreeChangeResult["errors"]): TreeChangeResult {
    return {ok: false, changed: [], errors};
  }

  /**
   * 将一批派单收进一个组（`groupId` 为空表示移出组）。校验三件事：每条派单均在记录里；组存在且未取消（移出组时不校验）；
   * 成员父节点一致——组的位置由成员父推导，父不一致意味着组在树中无位置。已在组里的成员允许改到另一个组，但同样受父一致约束。
   */
  assignGroup(root: string, ids: readonly string[], groupId: string): TreeChangeResult {
    const want = IdFormatUtils.of().normalizeGroupId(groupId);
    const rows = DispatchReadsModel.of().readDispatches(root);
    const byId = new Map(rows.map((d) => [String(d.id), d] as const));
    const errors: TreeChangeResult["errors"] = [];

    const uniqueIds = [...new Set(ids.map((x) => String(x ?? "").trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return LoopTreeService.of().fail([{id: "", reason: "未指定派单"}]);

    if (want) {
      const group = GroupsModel.of().resolveGroupRef(root, want);
      if (!group) return LoopTreeService.of().fail([{
        id: want,
        reason: `分组 ${want} 不存在：先执行 capitalist tree group new <标题> 建组`
      }]);
      if (String(group.state ?? "") === GROUP_RECORD_STATE.canceled) {
        return LoopTreeService.of().fail([{
          id: want,
          reason: `分组 ${want} 已取消：不能作为前置。改挂仍在推进的前置，或新建一个组后重试。`
        }]);
      }
    }

    // 父一致：以批内第一条的父为基准，与批内其余成员及组内既有成员逐一比对。
    errors.push(...LoopTreeService.of().parentConflicts(root, byId, uniqueIds, want));
    if (errors.length > 0) return LoopTreeService.of().fail(errors);

    const patches = new Map<string, TreePatch>();
    for (const id of uniqueIds) patches.set(id, {set: want ? {group: want} : {group: undefined}});
    return {ok: true, changed: TreeOpsModel.of().patchTree(root, patches).map((d) => String(d.id)), errors: []};
  }

  /**
   * 同组必须共享父节点：批内第一条的父是基准，批内其余成员与组内既有成员逐一比对。
   * 若不在此处拦截，入组后组节点会在树里挂到两个父节点下，下游无法确定等待哪个前置。
   */
  private parentConflicts(
    root: string,
    byId: ReadonlyMap<string, Dispatch>,
    ids: readonly string[],
    groupId: string,
  ): TreeChangeResult["errors"] {
    const errors: TreeChangeResult["errors"] = [];
    const parentOf = (id: string): string => {
      const d = byId.get(id);
      return d ? PrerequisitesRules.of().parentOf(d) : "";
    };
    let base = "";
    for (const id of ids) {
      if (!byId.has(id)) continue;
      base = parentOf(id);
      break;
    }
    for (const id of ids) {
      if (!byId.has(id)) {
        errors.push({id, reason: "派单不在记录里（可能已归档）：先核对编号"});
        continue;
      }
      if (parentOf(id) !== base) {
        errors.push({
          id,
          reason: `本派单父节点是 ${parentOf(id) || "（根）"}，与同组其他成员 ${base || "（根）"} 不一致：同一组成员必须共享父节点`,
        });
      }
    }
    if (!groupId) return errors;
    const idx = GroupOpsModel.of().groupIndexFrom(root, [...byId.values()]);
    for (const m of idx.members.get(groupId) ?? []) {
      if (ids.includes(m) || !byId.has(m)) continue;
      if (parentOf(m) !== base) {
        errors.push({
          id: m,
          reason: `组内已有成员 ${m} 的父节点是 ${parentOf(m) || "（根）"}，与本批 ${base || "（根）"} 不一致`,
        });
      }
    }
    return errors;
  }

  // 计算改挂要写的补丁：位置与前置均未变的记入 unchanged，其余按目标父节点重写。
  private reassignPatches(
    byId: ReadonlyMap<string, Dispatch>,
    ids: readonly string[],
    parent: string,
    covered: ReadonlySet<string>,
    idx: GroupIndex,
    reason: string,
  ): { patches: Map<string, TreePatch>; unchanged: string[] } {
    const patches = new Map<string, TreePatch>();
    const unchanged: string[] = [];
    for (const id of ids) {
      const cur = byId.get(id);
      if (!cur) continue;
      const from = PrerequisitesRules.of().parentOf(cur);
      const nextAfter = DependencyRules.of().remainingAfter(cur, from, covered, idx);
      // 位置与前置均无变化时不修改记录：重复执行同一份改挂不留下“已改”的假象。
      if (from === parent && DependencyRules.of().sameAfter(cur.after, nextAfter)) {
        unchanged.push(id);
        continue;
      }
      patches.set(
        id,
        parent
          ? {
            set: {
              parent,
              parent_reason: reason,
              after: nextAfter.length > 0 ? nextAfter : undefined,
            },
          }
          : {set: {parent: undefined, parent_reason: undefined, after: undefined}},
      );
    }
    return {patches, unchanged};
  }

  /**
   * 将一批派单改挂到同一个父节点（`parentId` 为空表示摘成根）。
   *
   * 拒绝条件：派单不存在、父节点不存在、父节点已收尾（关闭或判失败不再重试）、改挂后成环。
   * 成环检测走 `ancestorsOf`，派单与组共用同一条上溯路径：挂组与挂派单的环是同一种环。
   */
  reassignParent(
    root: string,
    ids: readonly string[],
    parentId: string,
    reason: string,
  ): TreeChangeResult {
    /*
     * 落盘一律写入归一形态：调用方可能写 `#G01`、`G01` 或 `g1`，记录里只应有 `G1`。
     * 判定层虽会统一两种形态，但二者并存会让按 parent 字段的检索结果不完整，
     * 也让导出与人工核对多一层换算。
     */
    const rawParent = String(parentId ?? "").trim();
    const parent = IdFormatUtils.of().normalizeGroupId(rawParent) || rawParent;
    const rows = DispatchReadsModel.of().readDispatches(root);
    const byId = new Map(rows.map((d) => [String(d.id), d] as const));
    const errors: TreeChangeResult["errors"] = [];
    const uniqueIds = [...new Set(ids.map((x) => String(x ?? "").trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return LoopTreeService.of().fail([{id: "", reason: "未指定派单"}]);

    if (parent) {
      const gid = IdFormatUtils.of().normalizeGroupId(parent);
      if (gid) {
        const group = GroupsModel.of().resolveGroupRef(root, gid);
        if (!group) return LoopTreeService.of().fail([{
          id: gid,
          reason: `分组 ${gid} 不存在：先执行 capitalist tree group new <标题> 建组`
        }]);
        if (String(group.state ?? "") === GROUP_RECORD_STATE.canceled) {
          return LoopTreeService.of().fail([{
            id: gid,
            reason: `分组 ${gid} 已取消：不能作为前置。改挂仍在推进的前置，或新建一个组后重试。`
          }]);
        }
      } else {
        const p = byId.get(parent);
        if (!p) return LoopTreeService.of().fail([{id: parent, reason: `父节点 ${parent} 不在记录里`}]);
        /*
         * 已收尾的父节点不再有产出，挂到其上意味着永久等待。建派单校验（`checkTreeEdge`）已经拦过
         * 这一条，但改父节点走的是本函数，不补这一步会让已有派单挂到一个不会再产生结果的节点上。
         */
        if (p.status === DISPATCH_STATUS.canceled) {
          return LoopTreeService.of().fail([
            {
              id: parent,
              reason: `父节点 ${parent} 已取消，不会再有产出：改挂仍会产出的前置，或先摘成根再排`,
            },
          ]);
        }
        if (p.status === DISPATCH_STATUS.failed && String(p.retry_verdict ?? "") === "give_up") {
          return LoopTreeService.of().fail([
            {
              id: parent,
              reason:
                `父节点 ${parent} 已判定失败且不再重试（${String(p.note ?? "").slice(0, 60) || "无备注"}）：` +
                `挂在该节点上将永久等待，先 capitalist retry ${parent} 或改挂其他前置`,
            },
          ]);
        }
      }
      if (!String(reason ?? "").trim()) {
        return LoopTreeService.of().fail([{id: "", reason: "改挂必须写理由（PARENT_REASON）：说明为何必须先完成父节点"}]);
      }
    }

    // 成环：新父的上溯链里出现本批任一节点即拒绝。
    const idx = GroupOpsModel.of().groupIndexFrom(root, rows);
    if (parent) {
      const up = new Set([parent, ...GroupGraphRules.of().ancestorsOf(parent, rows, idx)]);
      for (const id of uniqueIds) {
        if (up.has(id)) errors.push({id, reason: `改挂到 ${parent} 会成环：${parent} 已在 ${id} 的下游`});
      }
    }
    for (const id of uniqueIds) if (!byId.has(id)) errors.push({id, reason: "派单不在记录里（可能已归档）：先核对编号"});
    if (errors.length > 0) return LoopTreeService.of().fail(errors);

    /*
     * 结构清理：`parent` 与遗留的 `after` 共同表达依赖，改挂时不能只改其中一个。
     *
     * 挂组时清除指向组成员的 `after`：组边已经是这一批的概括，成员边保留会让
     * 同一批前置重复记录 —— 界面只报成员号，组取消后也仍被成员边阻塞。
     * 摘成根节点时清除全部 `after`：摘根的含义是“不再等待任何前置”，
     * 只删 `parent` 会让派单虽已摘根却仍停留在原队列位置。
     */
    const gid = IdFormatUtils.of().normalizeGroupId(parent);
    const covered = new Set<string>(gid ? (idx.members.get(gid) ?? []) : []);
    if (gid) covered.add(gid);
    const {
      patches,
      unchanged
    } = LoopTreeService.of().reassignPatches(byId, uniqueIds, parent, covered, idx, String(reason));
    const touched = TreeOpsModel.of().patchTree(root, patches);
    return {ok: true, changed: touched.map((d) => String(d.id)), unchanged, errors: []};
  }

  /**
   * 取消组：下游按已收尾放行。
   *
   * 不改成员记录：成员的 `group` 字段保留供追溯，组本身置为关闭。
   */
  closeGroup(root: string, groupId: string, note: string): TreeChangeResult {
    const id = IdFormatUtils.of().normalizeGroupId(groupId);
    if (!id) return LoopTreeService.of().fail([{
      id: String(groupId),
      reason: "不是组号：写成 #G01 或 GROUP: new <组标题>"
    }]);
    const groups = GroupsModel.of().readGroups(root);
    const hit = groups.find((g) => g.id === id);
    if (!hit) return LoopTreeService.of().fail([{
      id,
      reason: `分组 ${id} 不存在：先执行 capitalist tree group new <标题> 建组`
    }]);
    const next = groups.map((g) =>
      g.id === id
        ? {...g, state: GROUP_RECORD_STATE.canceled, ...(note ? {note} : {})}
        : g,
    );
    GroupsModel.of().writeGroups(root, next);
    return {ok: true, changed: [id], errors: []};
  }

  /**
   * 将新派单插到锚点之前或之后。`before`：新派单接管锚点的位置，锚点（整组时是全部成员）改挂新派单；`after`：新派单挂到锚点下，
   * 锚点原有的下游改挂新派单——否则新派单仅与锚点并列，无法插入中间。
   * 进行中节点三种处置：`halt`（默认）退回 `open` 并写 `restructured_at`，父未完成时不进队列；`keep` 不中断（产出可能基于旧上游，
   * 正确性由调用方承担）；`drop` 转 `canceled`、备注「结构变更取消」。
   * 结构变更不写 `yield_rank`：让位专用于「立即执行抢槽」，共用标记会让界面将「待重做」显示成「已让位」，恢复顺序也会互相干扰。
   */
  insertNode(root: string, opt: InsertOptions): InsertResult {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const byId = new Map(rows.map((d) => [String(d.id), d] as const));
    const groups = GroupsModel.of().readGroups(root);
    const idx = GroupOpsModel.of().groupIndexFrom(root, rows);
    const mode: InsertMode = opt.mode ?? "halt";

    const newRow = byId.get(String(opt.newId));
    if (!newRow) {
      return {ok: false, changed: [], errors: [{id: opt.newId, reason: "新派单还不在记录里"}], stopDispatches: []};
    }

    const gid = IdFormatUtils.of().normalizeGroupId(opt.anchor);
    const isGroup = Boolean(gid && idx.byId.has(gid));
    const anchorId = isGroup ? gid : String(opt.anchor ?? "").trim();
    const anchorRows = isGroup
      ? (idx.members.get(gid) ?? []).map((m) => byId.get(m)).filter((d): d is Dispatch => Boolean(d))
      : [byId.get(anchorId)].filter((d): d is Dispatch => Boolean(d));
    if (anchorRows.length === 0) {
      return {ok: false, changed: [], errors: [{id: anchorId, reason: "锚点不在记录里"}], stopDispatches: []};
    }
    // 终态锚点无产出，在其前后插入均无意义。
    const deadAnchor = anchorRows.find((d) =>
      ([DISPATCH_STATUS.canceled, DISPATCH_STATUS.done] as readonly string[]).includes(String(d.status ?? "")),
    );
    if (deadAnchor) {
      return {
        ok: false,
        changed: [],
        errors: [{id: String(deadAnchor.id), reason: "锚点已收尾，在其前后插入均不改变顺序"}],
        stopDispatches: [],
      };
    }

    // 新派单的父与新位置：before 时接管锚点的父，after 时挂到锚点下。
    const nextParentOf = new Map<string, string>();
    if (opt.where === "before") {
      const anchorParent = PrerequisitesRules.of().parentOf(anchorRows[0] as Dispatch);
      if (String(newRow.parent ?? "") !== anchorParent) nextParentOf.set(String(newRow.id), anchorParent);
      for (const a of anchorRows) nextParentOf.set(String(a.id), String(newRow.id));
    } else {
      if (String(newRow.parent ?? "") !== anchorId) nextParentOf.set(String(newRow.id), anchorId);
      // 锚点原有下游改挂新派单：组成员不算下游（组成员不等于组的下游）。
      const memberSet = new Set(isGroup ? anchorRows.map((d) => String(d.id)) : []);
      for (const d of rows) {
        const id = String(d.id);
        if (id === String(newRow.id) || memberSet.has(id)) continue;
        if (PrerequisitesRules.of().parentOf(d) === anchorId) nextParentOf.set(id, String(newRow.id));
      }
    }

    // 进行中处置：仅修改改挂涉及的节点及其下游，`keep` 时不修改任何节点。
    const stopDispatches: string[] = [];
    const statusOf = new Map<string, Partial<Dispatch> & { restructured_at?: string }>();
    if (mode !== "keep") {
      for (const d of rows) {
        const id = String(d.id);
        if (!nextParentOf.has(id)) continue;
        if (!IN_FLIGHT.has(String(d.status ?? ""))) continue;
        if (mode === "halt") {
          statusOf.set(id, {
            status: DISPATCH_STATUS.open,
            restructured_at: new Date().toISOString(),
          } as Partial<Dispatch>);
          stopDispatches.push(id);
        } else {
          statusOf.set(id, {
            status: DISPATCH_STATUS.canceled,
            done_at: new Date().toISOString(),
            // 结构变更由监工发起，不是用户取消。
            by: ACTOR.supervisor,
            note: "结构变更取消：上游已改，基于旧上游的产出不再适用",
          } as Partial<Dispatch>);
          stopDispatches.push(id);
        }
      }
    }

    const patches = new Map<string, TreePatch>();
    for (const id of new Set([...nextParentOf.keys(), ...statusOf.keys()])) {
      const p = nextParentOf.get(id);
      const patch = statusOf.get(id);
      patches.set(id, {
        set: {...(p === undefined ? {} : {parent: p}), ...(patch ?? {})},
        // 进行中判定已将已收尾的派单排除在外；仍带上这条约束，防止读取与写入之间有人结束这条派单。
        skipIfSettled: patch !== undefined,
      });
    }
    const touched = TreeOpsModel.of().patchTree(root, patches);
    /*
     * 状态变化后须同步任务池：任务池是派单状态的投影，不同步会让左栏一直显示
     * “执行中”，而该派单已在等待重做。
     */
    for (const d of touched) if (statusOf.has(String(d.id))) TasksModel.of().syncTaskForDispatch(root, d);
    return {ok: true, changed: touched.map((d) => String(d.id)), errors: [], stopDispatches};
  }
}
