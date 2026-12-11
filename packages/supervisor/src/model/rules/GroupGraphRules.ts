/** 分组的状态派生与放行判定：组不保存状态，只存标题与取消标记，其余由成员派单实时算出。
 *  成员按 `lineage` 聚合成「事项」再计完成（`groupItemsOf` 是唯一聚合入口），事项状态取最后一次尝试——
 *  否则重派一个已验收的成员会将组立即判为已完成、下游提前放行；接替派单与被接替事项合并为同一事项。
 *  三项判定：`groupStatusOf`（状态归类）、`groupSettled`（能否放行下游）、`ancestorsOf`（上溯，成环检测共用）。 */

import type {Dispatch} from "../record/DispatchReadsModel";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
import {PrerequisitesRules} from "./PrerequisitesRules";
import {ATTEMPT_STATE, DISPATCH_STATUS, DispatchStatusModel, type AttemptState} from "../record/DispatchStatusModel";
import {IdMapModel} from "../record/IdMapModel";
import type {GroupIndex} from "../record/GroupsModel";


// 组状态。优先级：`canceled` > `blocked` > `running` > `review` > `waiting` > `queued` > `done`。
export const GROUP_STATE = Object.freeze({
  queued: "queued",
  running: "running",
  review: "review",
  waiting: "waiting",
  done: "done",
  blocked: "blocked",
  canceled: "canceled",
} as const);


export type GroupState = (typeof GROUP_STATE)[keyof typeof GROUP_STATE];


// 一个组的派生状态。
export interface GroupStatus {
  id: string;
  state: GroupState;
  // 事项总数：同一件事重派多次只算一项，接替的派单与被接替事项算一项。
  total: number;
  // 已完成的事项数（`done`；人工结束的 `closed` 不计入，但阻塞放行时按已结束处理）。
  done: number;
  // 尚未到终态的事项，取各自代表派单的 id（含待重试的失败）。
  pending: string[];
  // 判定为不再重试的失败事项，取各自代表派单的 id。
  failed: string[];
  // 断链位置：第一个不再重试的失败事项的代表派单；未断链为空串。
  brokenAt: string;
}


// 组内一件事：同一 lineage 的全部派单，加上接替过来的链。
export interface GroupItem {
  // 事项键：被接替事项的 lineage；无接替时就是事项自身的 lineage。
  key: string;
  // 该事项的全部派单 id，按记录顺序。
  ids: string[];
  // 代表派单：记录里最新的一个，用于显示与按号操作。
  head: string;
  // 合并后的状态。
  state: AttemptState;
}


// 一条派生链（同一件事）的键。规则在 `core/record/prerequisites`，此处仅重新导出。
export {PrerequisitesRules} from "./PrerequisitesRules";

export class GroupGraphRules {
  private static instance: GroupGraphRules | null = null;

  static of(): GroupGraphRules {
    return (GroupGraphRules.instance ??= new GroupGraphRules());
  }

  /**
   * 组状态的中文说法。命令行与提示词共用同一处，避免一边写“断链”一边写“失败”。
   *
   * 这不是界面文案出口（界面文案仍走 `MessageRenderService`）：本处供调用方与模型使用
   * 结构状态，取值集合与 {@link GroupState} 一一对应，改一处即全局一致。
   */
  groupStateWord(s: GroupState): string {
    switch (s) {
      case GROUP_STATE.queued:
        return "排队中";
      case GROUP_STATE.running:
        return "执行中";
      case GROUP_STATE.review:
        return "待复核";
      case GROUP_STATE.waiting:
        return "等待重派";
      case GROUP_STATE.done:
        return "已完成";
      case GROUP_STATE.blocked:
        return "已断链";
      case GROUP_STATE.canceled:
        return "已取消";
      default:
        return String(s);
    }
  }

  /**
   * 将一个组的成员聚合成事项。组的计数、判定、展示均由此获取，不另设推导。
   *
   * 两步：先按 `supersedes` 将接替派单与被接替事项并入同一集合（并查集，键取被接替者的
   * lineage，保证事项键在接替前后不变），再按集合汇总状态。目标已归档或不在本组时跳过
   * 合并，不抛异常：建立派单时已校验，归档属于后续变化。
   *
   * 事项状态取最后一次尝试：重派的派单在链尾，旧派单的 `done` 不再覆盖新派单的进行中状态。
   */
  groupItemsOf(gid: string, rows: readonly Dispatch[], idx: GroupIndex): GroupItem[] {
    const key = IdFormatUtils.of().normalizeGroupId(gid);
    if (!key) return [];
    const memberIds = idx.members.get(key) ?? [];
    if (memberIds.length === 0) return [];
    const byId = new Map(rows.map((d) => [String(d.id), d] as const));
    const memberSet = new Set(memberIds);

    const up = new Map<string, string>();
    const find = (x: string): string => {
      let cur = x;
      while (up.has(cur) && up.get(cur) !== cur) cur = up.get(cur) as string;
      if (cur !== x) up.set(x, cur);
      return cur;
    };
    // 让接替单所在的集合指向被接替事项，合并后事项键仍是原来的 lineage。
    const union = (target: string, superseder: string): void => {
      const a = find(target);
      const b = find(superseder);
      if (a !== b) up.set(b, a);
    };

    for (const id of memberIds) {
      const d = byId.get(id);
      const sup = String((d as { supersedes?: unknown } | undefined)?.supersedes ?? "").trim();
      if (!d || !sup || !memberSet.has(sup)) continue;
      const target = byId.get(sup);
      if (!target) continue;
      union(PrerequisitesRules.of().lineageOf(target), PrerequisitesRules.of().lineageOf(d));
    }

    const buckets = new Map<string, { ids: string[]; rows: Dispatch[] }>();
    for (const id of memberIds) {
      const d = byId.get(id);
      // 成员记录已不存在（归档或手动删除）：按已结束处理，不占分母，也不计完成。
      if (!d) continue;
      const root = find(PrerequisitesRules.of().lineageOf(d));
      const cur = buckets.get(root) ?? {ids: [], rows: []};
      cur.ids.push(String(d.id));
      cur.rows.push(d);
      buckets.set(root, cur);
    }

    return [...buckets.entries()].map(([k, v]) => ({
      key: k,
      ids: v.ids,
      head: v.ids[v.ids.length - 1] ?? k,
      state: DispatchStatusModel.of().attemptsStateOf(v.rows),
    }));
  }

  // 派生一个组的状态。组不存在时返回 `null`。
  groupStatusOf(
    gid: string,
    rows: readonly Dispatch[],
    idx: GroupIndex,
  ): GroupStatus | null {
    const key = IdFormatUtils.of().normalizeGroupId(gid);
    const group = key ? idx.byId.get(key) : undefined;
    if (!key || !group) return null;

    const items = GroupGraphRules.of().groupItemsOf(key, rows, idx);
    const byId = new Map(rows.map((d) => [String(d.id), d] as const));

    let done = 0;
    const pending: string[] = [];
    const failed: string[] = [];
    let running = false;
    let review = false;
    let waiting = false;

    for (const item of items) {
      if (item.state === ATTEMPT_STATE.done) {
        done += 1;
        continue;
      }
      // 人工结束的事项按已结束处理：不阻塞放行，也不计入完成数。
      if (item.state === ATTEMPT_STATE.canceled) continue;
      if (item.state === ATTEMPT_STATE.dead) {
        failed.push(item.head);
        continue;
      }
      pending.push(item.head);
      const st = String(byId.get(item.head)?.status ?? "");
      if (st === DISPATCH_STATUS.claimed) running = true;
      else if (st === DISPATCH_STATUS.reported || st === DISPATCH_STATUS.review) review = true;
      // 可重试的失败：尚未到终态，等待重派。整组因此处于等待，不显示成排队。
      else if (DispatchStatusModel.of().isFailed(st)) waiting = true;
      /*
       * `open` 归 queued：该事项的前置是否满足，由调度判定（`deps` / 森林视图），
       * 组层不查看事项之间的依赖关系，不重复推导。组的 waiting 只表示“等待重派”。
       */
    }

    const brokenAt = failed[0] ?? "";
    let state: GroupState;
    if (String(group.state ?? "") === GROUP_STATE.canceled) state = GROUP_STATE.canceled;
    else if (failed.length > 0) state = GROUP_STATE.blocked;
    else if (running) state = GROUP_STATE.running;
    else if (review) state = GROUP_STATE.review;
    else if (waiting) state = GROUP_STATE.waiting;
    else if (pending.length === 0) state = GROUP_STATE.done;
    else state = GROUP_STATE.queued;

    return {id: key, state, total: items.length, done, pending, failed, brokenAt};
  }

  /**
   * 挂在该组下的下游能否放行：组被人工取消（`state: canceled`），或组内无「不再重试的失败」
   * 且全部成员已结束（`done` / `closed` / 记录缺失）。可重试的失败既不算放行也不算断链：失败仍在
   * 等待重派，下游也继续等待；这与「等待一个可恢复的父节点」是同一件事。
   */
  groupSettled(
    gid: string,
    rows: readonly Dispatch[],
    idx: GroupIndex,
  ): { settled: boolean; pending: string[]; failed: string[] } {
    const st = GroupGraphRules.of().groupStatusOf(gid, rows, idx);
    if (!st) return {settled: false, pending: [], failed: []};
    if (st.state === GROUP_STATE.canceled) return {settled: true, pending: [], failed: []};
    if (st.failed.length > 0) return {settled: false, pending: st.pending, failed: st.failed};
    return {settled: st.pending.length === 0, pending: st.pending, failed: []};
  }

  /**
   * 从节点出发一路上溯的父链（不含自身）。
   *
   * 派单的父是 `parent`；组的父是“任一成员的父”。组无自己的父字段，位置由成员推导，
   * 因此成员的父必须一致（建组时校验）。遇到记录缺失即停止，不抛异常。
   */
  ancestorsOf(
    nodeId: string,
    rows: readonly Dispatch[],
    idx: GroupIndex,
    limit = 256,
  ): string[] {
    const byId = new Map(rows.map((d) => [String(d.id), d] as const));
    const out: string[] = [];
    const seen = new Set<string>([String(nodeId)]);

    const parentNodeOf = (id: string): string => {
      const key = IdFormatUtils.of().normalizeGroupId(id);
      if (key && idx.byId.has(key)) {
        const members = idx.members.get(key) ?? [];
        for (const m of members) {
          const d = byId.get(m);
          const p = d ? PrerequisitesRules.of().parentOf(d) : "";
          if (p) return p;
        }
        return "";
      }
      const d = byId.get(String(id));
      return d ? PrerequisitesRules.of().parentOf(d) : "";
    };

    let cur = parentNodeOf(String(nodeId));
    while (cur && out.length < limit) {
      const gid = IdFormatUtils.of().normalizeGroupId(cur);
      const norm = gid && idx.byId.has(gid) ? gid : cur;
      if (seen.has(norm)) break;
      seen.add(norm);
      out.push(norm);
      cur = parentNodeOf(norm);
    }
    return out;
  }
}
