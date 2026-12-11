/** 任务树重构：状态更正、被取代节点退出、改挂与合并成单根。与 `tree rebuild` 的分工是：`tree rebuild` 处理
 *  「同一件事写了多条记录」，本模块处理「树本身不对」。先规划后写入磁盘：`planRestructure` 纯读产出补丁与两份清单，不通过时 `errors` 逐条说明、
 *  记录不作任何改动；`applyRestructure` 一次整表写入，只改 `status` / `parent` / `group` 与对应说明字段。
 *  拒绝四类：父已收尾、成环、同组父不一致、目标缺失或组已取消。 */

import {LIMITS as GUARD_LIMITS} from "../guard/Limits";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
import {ACTOR, DISPATCH_STATUS, DispatchStatusModel} from "../record/DispatchStatusModel";
import {GROUP_RECORD_STATE, type Group, type GroupIndex, GroupsModel} from "../record/GroupsModel";
import {IdMapModel} from "../record/IdMapModel";
import {NodeRefRules} from "./NodeRefRules";
import {PrerequisitesRules} from "./PrerequisitesRules";
import {WORKER_STATUS, WorkersModel} from "../record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../record/DispatchReadsModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {GROUP_STATE, GroupGraphRules} from "./GroupGraphRules";
import {DependencyRules} from "./DependencyRules";

/**
 * 计划里代表“待新建的分组”的占位号。
 *
 * 必须是合法的组号形态（`normalizeGroupId` 只认 `G<数字>`），否则模拟记录里成员无法入组，
 * 前后对照会显示合并未生效。`G0` 不会被 `issueGroupNo` 分配（从 1 起）。
 */

export interface RestructureInput {
  // 人工认定某派单已完成。必须写依据。
  complete?: Array<{ id: string; why?: string }>;
  // 人工认定某派单已被另一派单取代。`by` 必须已完成。
  supersede?: Array<{ id: string; by: string; why?: string }>;
  // 改挂：将节点（或整组）移到另一个父节点。必须写依据。
  rehang?: Array<{ id: string; parent: string; why?: string }>;
  // 入组：将节点收进已有组。
  group?: Array<{ id: string; group: string; why?: string }>;
  // 合并锚点：将全部未完工根并入该组。未提供时自动选择一个组根或新建组。
  mergeRootsUnder?: string;
}

// 记录里的一行结构快照，用于前后对照。

export interface RowSnapshot {
  id: string;
  status: string;
  parent: string;
  group: string;
}

export interface StatusCorrection {
  id: string;
  from: string;
  to: string;
  why: string;
}

export interface SupersedeEntry {
  id: string;
  by: string;
  why: string;
}

export interface RehangEntry {
  id: string;
  from: string;
  to: string;
  why: string;
}

export interface MembershipEntry {
  id: string;
  group: string;
  why: string;
}

// 合并方案。`create` 表示需要新建一个组来合并并行的根。

export interface MergePlan {
  mode: "existing" | "create";
  group: string;
  title: string;
  members: string[];
  why: string;
}

export interface RestructureError {
  id: string;
  reason: string;
}

// 可写入磁盘的一条补丁。

export interface RowPatch {
  id: string;
  patch: Record<string, unknown>;
}

export interface RestructurePlan {
  ok: boolean;
  errors: RestructureError[];
  warnings: string[];
  corrections: StatusCorrection[];
  superseded: SupersedeEntry[];
  rehangs: RehangEntry[];
  memberships: MembershipEntry[];
  merge: MergePlan | null;
  before: RowSnapshot[];
  after: RowSnapshot[];
  // 未完工根，已剔除“已失败且无后续”的根。
  rootsBefore: string[];
  rootsAfter: string[];
  // 被剔除的失败根，单独列出供核对。
  exemptBefore: string[];
  exemptAfter: string[];
  patches: RowPatch[];
}

// 组号判定：只认记录里已有的组，与 `isGroupRef` 的语法判定分开。

interface PlanContext {
  root: string;
  input: RestructureInput;
  rows: Dispatch[];
  groups: Group[];
  idx: GroupIndex;
  byId: Map<string, Dispatch>;
  now: string;
  errors: RestructureError[];
  warnings: string[];
  patches: Map<string, Record<string, unknown>>;
  corrections: StatusCorrection[];
  superseded: SupersedeEntry[];
  rehangs: RehangEntry[];
  memberships: MembershipEntry[];
}

export class TreeRestructureRules {
  private static instance: TreeRestructureRules | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): TreeRestructureRules {
    return (TreeRestructureRules.instance ??= new TreeRestructureRules());
  }

  static readonly NEW_GROUP_ID = "G0";

  // 重构的输入计划。所有字段均可省略，省略时只做可推导的更正。

  private groupExists(idx: GroupIndex, id: string): boolean {
    return Boolean(id && idx.byId.has(id));
  }

  snapshotOf(rows: readonly Dispatch[], idx: GroupIndex): RowSnapshot[] {
    return rows
      .map((d) => ({
        id: String(d.id),
        status: String(d.status ?? ""),
        parent: PrerequisitesRules.of().parentOf(d),
        group: IdFormatUtils.of().normalizeGroupId((d as {
          group?: unknown
        }).group) || (idx.groupOf.get(String(d.id)) ?? ""),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * 未完工根：树上无父、且任务尚未结束的节点；关联到这些节点上的组以组号代表。
   *
   * 组将成员归并成一个节点：成员各自无父时，整组就是根。组已取消或已完成时不参与。
   * 失败根单列：此类根不会自行恢复，也不应阻止“只剩一个未完工根”的判定。
   */

  rootsOf(rows: readonly Dispatch[], groups: readonly Group[]): { roots: string[]; exempt: string[] } {
    const idx = GroupsModel.of().groupIndexOf(rows, groups);
    const byId = new Map(rows.map((d) => [String(d.id), d] as const));
    const rootSet = new Set<string>();

    for (const d of rows) {
      if (PrerequisitesRules.of().parentOf(d)) continue;
      if (DispatchStatusModel.of().isSettled(String(d.status ?? ""))) continue;
      rootSet.add(String(d.id));
    }

    for (const [gid, members] of idx.members) {
      const g = idx.byId.get(gid);
      if (!g || String(g.state ?? "") === GROUP_RECORD_STATE.canceled) continue;
      const parent =
        members
          .map((m) => byId.get(m))
          .map((d) => (d ? PrerequisitesRules.of().parentOf(d) : ""))
          .find((p) => p) ?? "";
      for (const m of members) rootSet.delete(m);
      const st = GroupGraphRules.of().groupStatusOf(gid, [...rows], idx);
      if (!st) continue;
      if (st.state === GROUP_STATE.done || st.state === GROUP_STATE.canceled) continue;
      if (!parent) rootSet.add(gid);
    }

    const all = [...rootSet];
    const exempt = all.filter((id) => Boolean(byId.get(id) && byId.get(id)!.status === DISPATCH_STATUS.failed));
    const exemptSet = new Set(exempt);
    return {roots: all.filter((id) => !exemptSet.has(id)), exempt};
  }

  // 一棵组或节点在树上的父节点：组取任一成员的父（成员父一致由校验保证）。

  private parentNodeOf(id: string, rows: readonly Dispatch[], idx: GroupIndex): string {
    const gid = IdFormatUtils.of().normalizeGroupId(id);
    if (gid && idx.byId.has(gid)) {
      for (const m of idx.members.get(gid) ?? []) {
        const d = rows.find((x) => String(x.id) === m);
        const p = d ? PrerequisitesRules.of().parentOf(d) : "";
        if (p) return p;
      }
      return "";
    }
    const d = rows.find((x) => String(x.id) === id);
    return d ? PrerequisitesRules.of().parentOf(d) : "";
  }

  // 改挂后是否成环；返回途经的节点链，供拒绝原因使用。

  private cyclePath(child: string, parent: string, rows: readonly Dispatch[], idx: GroupIndex): string[] {
    const seen: string[] = [];
    let cur = parent;
    while (cur) {
      if (cur === child) return [...seen, cur];
      if (seen.includes(cur)) return [...seen, cur];
      seen.push(cur);
      cur = this.parentNodeOf(cur, rows, idx);
    }
    return [];
  }

  /**
   * 规划一次重构。纯读：不改记录、不建组、不写任何文件。
   */
  /**
   * 规划期共享状态：记录快照、组索引、逐条收集的错误与补丁。
   * 阶段之间只靠这份状态与返回值交接；除补丁表外不修改任何内容，纯读记录。
   */

  private createPlanContext(root: string, input: RestructureInput): PlanContext {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const groups = GroupsModel.of().readGroups(root);
    return {
      root,
      input,
      rows,
      groups,
      idx: GroupsModel.of().groupIndexOf(rows, groups),
      byId: new Map(rows.map((d) => [String(d.id), d] as const)),
      now: new Date().toISOString(),
      errors: [],
      warnings: [],
      patches: new Map<string, Record<string, unknown>>(),
      corrections: [],
      superseded: [],
      rehangs: [],
      memberships: [],
    };
  }

  private patchOf(ctx: PlanContext, id: string): Record<string, unknown> {
    return ctx.patches.get(id) ?? {};
  }

  private setPatch(ctx: PlanContext, id: string, patch: Record<string, unknown>): void {
    ctx.patches.set(id, {...this.patchOf(ctx, id), ...patch});
  }

  private hasPatch(ctx: PlanContext, id: string): boolean {
    return ctx.patches.has(id);
  }

  // 组号写法按现有组展开成成员；不是组号则作为单个 id 处理。

  private expandRef(ctx: PlanContext, ref: string): string[] {
    const raw = String(ref ?? "").trim();
    const gid = NodeRefRules.of().isGroupRef(raw) ? IdFormatUtils.of().normalizeGroupId(raw) : "";
    if (gid && ctx.idx.byId.has(gid)) return (ctx.idx.members.get(gid) ?? []).map(String);
    return raw ? [raw] : [];
  }

  // 现有分组：成员父不一致时先拒绝，重构不能建立在不一致的结构上。

  private checkExistingGroups(ctx: PlanContext): void {
    for (const [gid, members] of ctx.idx.members) {
      const parents = new Set(members.map((m) => {
        const d = ctx.byId.get(m);
        return d ? PrerequisitesRules.of().parentOf(d) : "";
      }));
      if (parents.size > 1) {
        ctx.errors.push({
          id: gid,
          reason:
            `组 ${gid} 现有成员的父节点不一致（${[...parents].map((p) => p || "（根）").join("、")}）：` +
            "组的位置由成员父推导，先统一成员父节点再重构",
        });
      }
    }
  }

  // 已完成但状态未更新：上报后裁决未写入磁盘、复核期已过两种。

  private correctStaleStatuses(ctx: PlanContext): void {
    for (const d of ctx.rows) {
      const id = String(d.id);
      const status = String(d.status ?? "");
      if (status === DISPATCH_STATUS.reported) {
        const at = Date.parse(String((d as { reported_at?: string }).reported_at ?? ""));
        const expired = !Number.isFinite(at) || Date.now() - at >= GUARD_LIMITS.verdictHoldMs;
        const w = d.worker ? WorkersModel.of().loadWorker(ctx.root, String(d.worker)) : null;
        const workerGone =
          !w ||
          ((w.status === WORKER_STATUS.exited || w.status === WORKER_STATUS.done) && !(w.pid > 0 && ProcessStore.of().pidAlive(w.pid)));
        const evidence =
          String((d as { report_evidence?: string }).report_evidence ?? "").trim() ||
          String((d as { review_note?: string }).review_note ?? "").trim();
        if (expired && workerGone && evidence) {
          this.setPatch(ctx, id, {
            status: DISPATCH_STATUS.done,
            done_at: ctx.now,
            note: "重构核对：工作进程已上报完成并退出，派单仍停留在待裁决；更正为完成",
          });
          ctx.corrections.push({id, from: status, to: DISPATCH_STATUS.done, why: "已上报完成、进程已退出、裁决未写入磁盘"});
        } else if (!w || !workerGone) {
          ctx.warnings.push(`${id} 处于待裁决：工作进程仍未退出，本次不更正`);
        }
      } else if (status === DISPATCH_STATUS.review) {
        const until = Date.parse(String((d as { review_until?: string }).review_until ?? ""));
        if (Number.isFinite(until) && until <= Date.now()) {
          const note = String((d as { review_note?: string }).review_note ?? "").trim();
          this.setPatch(ctx, id, {
            status: DISPATCH_STATUS.done,
            done_at: ctx.now,
            note: note ? `${note}\n（重构核对：复核期已过，无人驳回，更正为完成）` : "重构核对：复核期已过，无人驳回；更正为完成",
          });
          ctx.corrections.push({id, from: status, to: DISPATCH_STATUS.done, why: "复核期已过且无人驳回"});
        }
      }
    }
  }

  // 将一个派单标记为由另一个派单取代；已收尾的保持不变，已取消的不重复标记。

  private closeAsSuperseded(ctx: PlanContext, target: Dispatch, by: Dispatch, why: string): void {
    const id = String(target.id);
    /*
     * 已收尾（done / canceled）的保持不变：那是既有结论。`failed` 不是结论，而是“本次未成功”，
     * 有明确的取代者时可以退出树，否则旧失败会一直占用一个断链位置。
     */
    if (DispatchStatusModel.of().isSettled(String(target.status ?? ""))) return;
    if (this.hasPatch(ctx, id) && String(this.patchOf(ctx, id).status ?? "") === DISPATCH_STATUS.canceled) return;
    this.setPatch(ctx, id, {
      status: DISPATCH_STATUS.canceled,
      done_at: ctx.now,
      by: ACTOR.supervisor,
      note: `重构核对：${why}`,
    });
    ctx.superseded.push({id, by: String(by.id), why});
  }

  // 已被取代：显式 supersedes 指针，以及同派生链上更晚的一次已完成尝试。

  private markSuperseded(ctx: PlanContext): void {
    for (const d of ctx.rows) {
      const by = ctx.byId.get(String((d as { supersedes?: unknown }).supersedes ?? ""));
      if (!by) continue;
      if (by.id === d.id) {
        ctx.errors.push({id: String(d.id), reason: "接替目标写成了自身：核对 supersedes 字段"});
        continue;
      }
      this.closeAsSuperseded(ctx, by, d, `已被 ${String(d.id)} 取代（supersedes 指针）`);
    }

    const chains = new Map<string, Dispatch[]>();
    for (const d of ctx.rows) {
      const key = PrerequisitesRules.of().lineageOf(d);
      const list = chains.get(key);
      if (list) list.push(d);
      else chains.set(key, [d]);
    }
    for (const chain of chains.values()) {
      if (chain.length < 2) continue;
      // 同一派生链跨组时不自动判取代：关闭一条可能让另一个组少一名成员，提前放行下游。
      const groupSet = new Set(chain.map((d) =>
        IdFormatUtils.of().normalizeGroupId((d as {
          group?: unknown
        }).group) || ctx.idx.groupOf.get(String(d.id)) || ""));
      if (groupSet.size > 1) {
        ctx.warnings.push(`派生链 ${PrerequisitesRules.of().lineageOf(chain[0] as Dispatch)} 跨多个组，未自动判定被取代的旧尝试`);
        continue;
      }
      const winner = [...chain].reverse().find((d) => DispatchStatusModel.of().isCompletionOf(d) && d.status === DISPATCH_STATUS.done);
      if (!winner) continue;
      const winnerAt = Date.parse(String(winner.at ?? ""));
      for (const d of chain) {
        if (d.id === winner.id) continue;
        const at = Date.parse(String(d.at ?? ""));
        if (Number.isFinite(at) && Number.isFinite(winnerAt) && at > winnerAt) continue;
        this.closeAsSuperseded(ctx, d, winner, `同一件事已由 ${String(winner.id)} 完成，这条旧尝试退出树`);
      }
    }
  }

  // 人工指定的更正：将处于待裁决/复核的派单改成完成，必须写明依据。

  private applyManualCompletions(ctx: PlanContext): void {
    for (const c of ctx.input.complete ?? []) {
      const id = String(c.id ?? "").trim();
      const d = ctx.byId.get(id);
      const why = String(c.why ?? "").trim();
      if (!d) {
        ctx.errors.push({id, reason: "要更正为完成的派单不在记录里"});
        continue;
      }
      if (d.status === DISPATCH_STATUS.done) continue;
      if (DispatchStatusModel.of().isTerminal(String(d.status ?? ""))) {
        ctx.errors.push({id, reason: `派单已收尾（${String(d.status)}）：已收尾的结论不改`});
        continue;
      }
      if (!why) {
        ctx.errors.push({id, reason: "更正为完成必须写明依据（--plan 的 why 字段）"});
        continue;
      }
      this.setPatch(ctx, id, {status: DISPATCH_STATUS.done, done_at: ctx.now, note: `重构核对：${why}`});
      ctx.corrections.push({id, from: String(d.status), to: DISPATCH_STATUS.done, why});
    }
  }

  // 人工指定的取代关系：被取代者须仍在推进，取代者必须已完成。

  private applyManualSupersedes(ctx: PlanContext): void {
    for (const s of ctx.input.supersede ?? []) {
      const id = String(s.id ?? "").trim();
      const byIdText = String(s.by ?? "").trim();
      const target = ctx.byId.get(id);
      const by = ctx.byId.get(byIdText);
      if (!target || !by) {
        ctx.errors.push({id: id || byIdText, reason: "取代关系里的派单不在记录里"});
        continue;
      }
      if (!String(s.why ?? "").trim()) {
        ctx.errors.push({id, reason: "认定被取代必须写明依据"});
        continue;
      }
      if (target.id === by.id) {
        ctx.errors.push({id, reason: "取代者与被取代者不能是同一派单"});
        continue;
      }
      if (DispatchStatusModel.of().isSettled(String(target.status ?? ""))) {
        ctx.errors.push({id, reason: `被取代的派单已收尾（${String(target.status)}）：已收尾的结论不改`});
        continue;
      }
      if (!DispatchStatusModel.of().isCompletionOf(by)) {
        ctx.errors.push({id: by.id, reason: `取代者 ${by.id} 尚未完成：不能作为取代依据`});
        continue;
      }
      this.closeAsSuperseded(ctx, target, by, String(s.why));
    }
  }

  // 改挂：将节点移到另一个节点或组下，必须写明依据。

  private planRehangs(ctx: PlanContext): void {
    for (const r of ctx.input.rehang ?? []) {
      const why = String(r.why ?? "").trim();
      const ids = this.expandRef(ctx, String(r.id ?? ""));
      if (ids.length === 0) {
        ctx.errors.push({id: String(r.id ?? ""), reason: "改挂目标不在记录里"});
        continue;
      }
      if (!why) {
        ctx.errors.push({id: ids.join("、"), reason: "改挂必须写明依据（为什么必须先完成新的父节点）"});
        continue;
      }
      const rawParent = String(r.parent ?? "").trim();
      const parent = rawParent ? (NodeRefRules.of().isGroupRef(rawParent) ? IdFormatUtils.of().normalizeGroupId(rawParent) : rawParent) : "";
      if (parent && !ctx.byId.has(parent) && !this.groupExists(ctx.idx, parent)) {
        ctx.errors.push({id: ids.join("、"), reason: `父节点“${parent}”不在记录里`});
        continue;
      }
      // 新父是组时，组边覆盖其成员：成员边不再单独留在 `after` 里。
      const parentGid = parent ? IdFormatUtils.of().normalizeGroupId(parent) : "";
      const covered = new Set<string>(parentGid ? (ctx.idx.members.get(parentGid) ?? []) : []);
      if (parentGid) covered.add(parentGid);
      for (const id of ids) {
        const d = ctx.byId.get(id);
        if (!d) {
          ctx.errors.push({id, reason: "派单不在记录里"});
          continue;
        }
        const from = PrerequisitesRules.of().parentOf(d);
        const nextAfter = DependencyRules.of().remainingAfter(d, from, covered, ctx.idx);
        // 位置与前置均无变化时不纳入计划：重复执行同一份计划不产生“已改”的假象。
        if (from === parent && DependencyRules.of().sameAfter(d.after, nextAfter)) continue;
        this.setPatch(ctx, id, {
          parent,
          parent_reason: `重构：${why}`,
          after: nextAfter.length > 0 ? nextAfter : undefined,
        });
        if (from === parent) {
          ctx.warnings.push(`${id} 的位置未变，已清除旧父留下的遗留前置`);
          continue;
        }
        ctx.rehangs.push({id, from, to: parent, why});
      }
    }
  }

  // 入组：将节点并入某个已有分组；已取消的组不能作为前置。

  private planMemberships(ctx: PlanContext): void {
    for (const g of ctx.input.group ?? []) {
      const gid = IdFormatUtils.of().normalizeGroupId(g.group ?? "");
      const group = gid ? ctx.idx.byId.get(gid) : undefined;
      const ids = this.expandRef(ctx, String(g.id ?? ""));
      const why = String(g.why ?? "").trim() || "重构：并入分组";
      if (!group) {
        ctx.errors.push({id: gid || String(g.group ?? ""), reason: "要加入的分组不存在"});
        continue;
      }
      if (String(group.state ?? "") === GROUP_RECORD_STATE.canceled) {
        ctx.errors.push({id: gid, reason: `分组 ${gid} 已取消：不能作为前置`});
        continue;
      }
      if (ids.length === 0) {
        ctx.errors.push({id: String(g.id ?? ""), reason: "入组目标不在记录里"});
        continue;
      }
      for (const id of ids) {
        const d = ctx.byId.get(id);
        if (!d) {
          ctx.errors.push({id, reason: "派单不在记录里"});
          continue;
        }
        this.setPatch(ctx, id, {group: gid});
        ctx.memberships.push({id, group: gid, why});
      }
    }
  }

  // 在模拟记录上校验每一条新边：父节点可挂载、不成环。

  private checkPlannedEdges(ctx: PlanContext, sim: Dispatch[], simIdx: GroupIndex, simById: Map<string, Dispatch>): void {
    for (const r of ctx.rehangs) {
      if (!r.to) continue;
      if (r.to === r.id) {
        ctx.errors.push({id: r.id, reason: "父节点不能是本派单"});
        continue;
      }
      const parentRow = simById.get(r.to);
      const parentIsGroup = this.groupExists(simIdx, r.to);
      if (!parentRow && !parentIsGroup) {
        ctx.errors.push({id: r.id, reason: `父节点“${r.to}”在记录里找不到`});
        continue;
      }
      if (parentRow) {
        if (parentRow.status === DISPATCH_STATUS.canceled) {
          ctx.errors.push({id: r.id, reason: `父节点 ${r.to} 已收尾（已取消）：不挂父节点，或改挂仍会产出的节点`});
          continue;
        }
        if (parentRow.status === DISPATCH_STATUS.done) {
          ctx.errors.push({
            id: r.id,
            reason: `父节点 ${r.to} 已收尾（已完成）：完成的节点不进树，改挂仍在推进的节点或摘成根`
          });
          continue;
        }
        if (
          parentRow.status === DISPATCH_STATUS.failed &&
          String((parentRow as { retry_verdict?: string }).retry_verdict ?? "") === "give_up"
        ) {
          ctx.errors.push({id: r.id, reason: `父节点 ${r.to} 已判定失败且不再重试：挂上后将永久等待`});
          continue;
        }
      }
      if (parentIsGroup) {
        const st = GroupGraphRules.of().groupStatusOf(r.to, sim, simIdx);
        if (!st) {
          ctx.errors.push({id: r.id, reason: `父组 ${r.to} 不存在`});
          continue;
        }
        if (st.state === GROUP_STATE.done || st.state === GROUP_STATE.canceled) {
          ctx.errors.push({
            id: r.id,
            reason: `父组 ${r.to} 已收尾（${st.state === GROUP_STATE.done ? "已完成" : "已取消"}）：完成的组不进树`
          });
          continue;
        }
        if (st.state === GROUP_STATE.blocked) ctx.warnings.push(`父组 ${r.to} 已断链：挂上后将随组一起停住`);
      }
      const path = this.cyclePath(r.id, r.to, sim, simIdx);
      if (path.length > 0) {
        ctx.errors.push({id: r.id, reason: `成环：${r.id} → ${path.join(" → ")}`});
      }
    }
  }

  // 改挂/入组后，每个组的成员父必须仍然一致：同一组成员共享前置，组才能归并成一个节点。

  private checkGroupParentsAfter(ctx: PlanContext, sim: Dispatch[], simIdx: GroupIndex, simById: Map<string, Dispatch>): void {
    for (const [gid, members] of simIdx.members) {
      const parents = new Set(members.map((m) => {
        const d = simById.get(m);
        return d ? PrerequisitesRules.of().parentOf(d) : "";
      }));
      if (parents.size > 1) {
        ctx.errors.push({
          id: gid,
          reason:
            `组 ${gid} 的成员父节点不一致（${[...parents].map((p) => p || "（根）").join("、")}）：` +
            "同一组成员必须共享父节点；整组改挂或先移出成员",
        });
      }
    }
  }

  /*
   * 规划一次重构。纯读：不改记录、不建组、不写任何文件。顺序有依赖：先拒绝不一致的组，
   * 再更正“名义上已完成”“已被取代”这两类历史遗留，然后处理人工指定的改挂与入组，
   * 最后在模拟记录上校验新边并尝试合并根。
   */

  plan(root: string, input: RestructureInput = {}): RestructurePlan {
    const ctx = this.createPlanContext(root, input);
    this.checkExistingGroups(ctx);
    this.correctStaleStatuses(ctx);
    this.markSuperseded(ctx);
    this.applyManualCompletions(ctx);
    this.applyManualSupersedes(ctx);
    this.planRehangs(ctx);
    this.planMemberships(ctx);

    // ── 5. 在模拟记录上校验每一条新边。 ──
    const sim = ctx.rows.map((d) => ({...d}));
    const simById = new Map(sim.map((d) => [String(d.id), d] as const));
    for (const [id, patch] of ctx.patches) {
      const d = simById.get(id);
      if (!d) continue;
      Object.assign(d as unknown as Record<string, unknown>, patch);
    }
    const simGroups = ctx.groups.map((g) => ({...g}));
    const simIdx = GroupsModel.of().groupIndexOf(sim, simGroups);
    this.checkPlannedEdges(ctx, sim, simIdx, simById);
    this.checkGroupParentsAfter(ctx, sim, simIdx, simById);

    // ── 6. 合并：剩下多个未完工根时收进一个组，组就是唯一根。 ──
    const beforeSnap = this.snapshotOf(ctx.rows, ctx.idx);
    const beforeRoots = this.rootsOf(ctx.rows, ctx.groups);
    const merge = this.planMerge(input, sim, simGroups, simById, ctx.errors, ctx.warnings);
    // 合并成员也要写成补丁，否则计划通过但记录无变化。
    for (const id of merge?.members ?? []) this.setPatch(ctx, id, {group: merge!.group});
    const afterRoots = this.rootsOf(sim, simGroups);
    const afterSnap = this.snapshotOf(sim, GroupsModel.of().groupIndexOf(sim, simGroups));

    if (ctx.errors.length === 0 && afterRoots.roots.length > 1) {
      ctx.errors.push({
        id: "",
        reason: `合并后仍有 ${afterRoots.roots.length} 个未完工根（${afterRoots.roots.join("、")}）：合并方案未收拢全部根`,
      });
    }

    return {
      ok: ctx.errors.length === 0,
      errors: ctx.errors,
      warnings: ctx.warnings,
      corrections: ctx.corrections,
      superseded: ctx.superseded,
      rehangs: ctx.rehangs,
      memberships: ctx.memberships,
      merge,
      before: beforeSnap,
      after: afterSnap,
      rootsBefore: beforeRoots.roots,
      rootsAfter: afterRoots.roots,
      exemptBefore: beforeRoots.exempt,
      exemptAfter: afterRoots.exempt,
      patches: [...ctx.patches.entries()].map(([id, patch]) => ({id, patch})),
    };
  }

  /**
   * 将多个未完工根合并成一个。
   *
   * 做法是复用组：组内的成员并行，组本身在森林里是一个节点。将所有无父的根收进同一个组，
   * 不改变任何派单的前置与执行顺序；组只是将其表达为“同一个入口”。
   * 已有且唯一的组根直接复用；无任何组根时新建一个；出现多个组根或显式锚点不是组时拒绝，
   * 因为选择哪个组作为入口是语义决定，不能靠猜测。
   */

  private planMerge(
    input: RestructureInput,
    sim: Dispatch[],
    simGroups: Group[],
    simById: Map<string, Dispatch>,
    errors: RestructureError[],
    warnings: string[],
  ): MergePlan | null {
    const rootsBefore = this.rootsOf(sim, simGroups);
    if (rootsBefore.roots.length <= 1) return null;

    const idx = GroupsModel.of().groupIndexOf(sim, simGroups);
    const anchorInput = String(input.mergeRootsUnder ?? "").trim();
    const anchor = anchorInput ? IdFormatUtils.of().normalizeGroupId(anchorInput) : "";
    let group = "";
    let mode: MergePlan["mode"] = "existing";

    if (anchor) {
      if (!idx.byId.has(anchor)) {
        errors.push({id: anchor, reason: "合并锚点必须是已存在的分组（组内并行，组本身作为唯一根）"});
        return null;
      }
      group = anchor;
    } else {
      const groupRoots = rootsBefore.roots.filter((id) => idx.byId.has(id));
      if (groupRoots.length === 1) {
        group = groupRoots[0] as string;
      } else if (groupRoots.length === 0) {
        group = TreeRestructureRules.NEW_GROUP_ID;
        mode = "create";
        simGroups.push({
          id: TreeRestructureRules.NEW_GROUP_ID,
          title: `重构合并（${rootsBefore.roots.length} 个入口）`,
          at: new Date().toISOString(),
          state: GROUP_RECORD_STATE.open,
          created_by: "restructure",
        });
      } else {
        errors.push({
          id: "",
          reason: `有多个组根（${groupRoots.join("、")}）：用 mergeRootsUnder 指定其中一个作为合并入口`,
        });
        return null;
      }
    }

    const members = rootsBefore.roots.filter((id) => id !== group);
    if (members.length === 0) return null;
    const groupMembers = members.filter((id) => idx.byId.has(id));
    if (groupMembers.length > 0) {
      errors.push({
        id: "",
        reason: `未完工根 ${groupMembers.join("、")} 本身是组：先将其展平为成员，或直接以该组为锚点`,
      });
      return null;
    }

    const anchorParent = this.parentNodeOf(group, sim, idx);
    if (anchorParent) {
      errors.push({
        id: group,
        reason: `合并锚点 ${group} 挂在 ${anchorParent} 下，不是根：以该组为锚点会使新成员与原有成员的父节点不一致`,
      });
      return null;
    }
    for (const id of members) {
      const d = simById.get(id);
      if (!d) continue;
      if (PrerequisitesRules.of().parentOf(d)) {
        errors.push({id, reason: `节点 ${id} 不是根，不能直接并入合并入口`});
        return null;
      }
      (d as { group?: string }).group = group;
    }

    if (mode === "create") warnings.push(`将新建分组合并 ${members.length} 个并行根`);
    return {
      mode,
      group,
      title: `重构合并（${members.length + 1} 个入口）`,
      members,
      why: "将并行的多棵树合并为一棵：同一个组作为唯一入口，组内并行",
    };
  }

}
