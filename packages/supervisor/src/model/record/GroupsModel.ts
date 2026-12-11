/**
 * 分组记录（`.capitalist/inbox/groups.jsonl`）：树上“多条派单共同作为某个后继前置”的结构节点。
 * 只存组自身属性——成员由派单的 `group` 字段表达，树位置由成员父节点推导，两者均不存储于此，
 * 因此不存在成员数不一致的同步问题。组的推进进度是另一套规则，在 `GroupGraphRules`。
 */

import {statSync} from "node:fs";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
import {TextUtils} from "../../kernel/util/TextUtils";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {IdMapModel} from "./IdMapModel";
import {inbox} from "./PathLayoutModel";
import {IdLockModel} from "./IdLockModel";
import type {Dispatch} from "./DispatchReadsModel";
// 本模块的可变状态。模块外不可见。
const state = {
  groupsCache: null as { root: string; key: string; rows: Group[] } | null,
};
/**
 * 组记录的存续状态。跨文件唯一来源，类型由此派生。
 *
 * 与 `GroupGraphRules` 的 `GROUP_STATE` 是两套取值：这里只记“在册 / 已取消”，
 * `GROUP_STATE` 描述组在树上的推进进度（排队、执行、待复核……）。两者不互相收敛。
 */
const GROUP_RECORD_STATE = Object.freeze({
  open: "open",
  canceled: "canceled",
} as const);
export type GroupRecordState = (typeof GROUP_RECORD_STATE)[keyof typeof GROUP_RECORD_STATE];

/**
 * 组记录。
 *
 * 组的语义只有一句：成员彼此并行、缺一不可，全体完成才算完成，任一成员失败即阻断后继。
 * 组号不属于三套编号——不发行任务号、不占用派发序、不启动进程；保存时不带 `#`，显示由
 * `groupNoLabel` 补零。
 */
export interface Group {
  // 组号（保存为 `G1`）。
  id: string;
  // 组标题，建组时写入，用于看板与命令行显示。
  title: string;
  // 建组时刻（ISO）。
  at: string;
  // 建组来源：`llm`（派单指令）或 `user`（命令行）。
  created_by?: string;
  // `canceled` 表示人工取消：挂在组下的下游按已收尾放行。默认按 `open`。
  state?: GroupRecordState;
  // 取消原因或补充说明。
  note?: string;
  // 组内曾加入过派单。归档会搬走成员，保留 `had_members` 字段以区分空组与已搬空的组。
  had_members?: boolean;
}

// 成员索引：由派单记录与组记录推导，是判定与视图的唯一来源。
export interface GroupIndex {
  // 组号 -> 组记录。
  byId: Map<string, Group>;
  // 组号 -> 成员派单 id（按记录顺序）。
  members: Map<string, string[]>;
  // 派单 id -> 组号。只登记指向真实组的派单。
  groupOf: Map<string, string>;
  // 写着组号但记录中无对应组的派单 id。用于报 `group_missing`。
  dangling: string[];
}

export class GroupsModel {
  private static instance: GroupsModel | null = null;

  static of(): GroupsModel {
    return (GroupsModel.instance ??= new GroupsModel());
  }

  // 组记录文件路径。
  groupsPath(root: string): string {
    return inbox.groups(root);
  }

  /**
   * 读全部组记录，按文件顺序返回。格式错误的行跳过。
   *
   * 与派单记录同样按 `size + mtime` 缓存：看板每几秒轮询一次，监工每轮均要读取一次，
   * 重复解析没有必要。写路径立即让缓存失效，写入后可立即读到新值。
   */
  readGroups(root: string): Group[] {
    const file = this.groupsPath(root);
    let key = "";
    try {
      const st = statSync(file);
      key = `${st.size}:${st.mtimeMs}`;
    } catch {
      // 记录尚未建立：返回空列表，不写缓存，文件建好后须能读取到新记录
      return [];
    }
    if (state.groupsCache && state.groupsCache.root === root && state.groupsCache.key === key) return state.groupsCache.rows.slice();
    /*
     * 读取时即归一：历史记录可能写成 `G01`（由显示形态 `#G01` 去掉 `#` 得到）。
     * 归一后同一组只保留第一条记录，避免 `G1` 与 `G01` 分成两个组、成员分散。
     */
    const seen = new Set<string>();
    const rows: Group[] = [];
    for (const g of JsonFileUtils.of().readJsonl<Group>(file)) {
      if (!g || typeof g.title !== "string") continue;
      const id = IdFormatUtils.of().normalizeGroupId(g.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      rows.push({...g, id});
    }
    state.groupsCache = {root, key, rows};
    return rows.slice();
  }

  /** 整份覆盖写。只用于改状态（取消）；新建一律使用 {@link appendGroup}。 */
  writeGroups(root: string, rows: readonly Group[]): void {
    JsonFileUtils.of().writeJsonl(this.groupsPath(root), rows);
    state.groupsCache = null;
  }

  // 追加一个组。返回是否写入成功。
  appendGroup(root: string, g: Group): boolean {
    const ok = JsonFileUtils.of().appendJsonl(this.groupsPath(root), g);
    state.groupsCache = null;
    return ok;
  }

  // 整体搬走记录文件后调用：文件已不存在，缓存中的旧行不能继续读出。
  invalidateGroupsCache(): void {
    state.groupsCache = null;
  }

  // 组号里的序号（`G12` -> 12）；非组号返回 0。
  groupNoOf(id: string): number {
    const norm = IdFormatUtils.of().normalizeGroupId(id);
    return norm ? Number(norm.slice(1)) : 0;
  }

  // 是否是组号形式（不校验是否存在）。归一化是唯一判据，不另写正则。
  looksLikeGroupRef(ref: string): boolean {
    return IdFormatUtils.of().normalizeGroupId(ref) !== "";
  }

  /**
   * 发行组号并写入组记录。组号在 `group-no` 锁内分配：临界区内读完全部组记录、取最大序号加 1、立刻追加占位记录，
   * 离开临界区时组号已被占用；读接口不产生分配副作用。组号只增不复用，建组失败不回滚已发行的号（与任务号同一规则）。
   * @returns 成功时返回组记录；取号锁被占用时返回原因，调用方据此拒绝建组。
   */
  issueGroupNo(
    root: string,
    input: { title: string; created_by?: string | undefined; at?: string | undefined },
  ): { ok: true; group: Group } | { ok: false; error: string } {
    const title = String(input.title ?? "").trim();
    if (!title) return {ok: false, error: "建组缺少标题"};
    try {
      return IdLockModel.of().withNoLock(root, "group-no", () => {
        const rows = this.readGroups(root);
        const next = rows.reduce((m, g) => Math.max(m, this.groupNoOf(g.id)), 0) + 1;
        const group: Group = {
          id: `G${next}`,
          title: title.slice(0, 120),
          at: String(input.at ?? "") || new Date().toISOString(),
          state: GROUP_RECORD_STATE.open,
          ...(input.created_by ? {created_by: String(input.created_by)} : {}),
        };
        if (!this.appendGroup(root, group)) return {ok: false, error: "组记录写入失败：检查 .capitalist 目录权限"};
        return {ok: true, group};
      });
    } catch (e) {
      return {ok: false, error: TextUtils.errText(e)};
    }
  }

  /**
   * 将 `#G1` / `G1` 解析成组记录。
   *
   * 只认组号形式，不做模糊匹配：组号与派单号不会互相误判（派单号不以 G 开头）。
   */
  resolveGroupRef(root: string, ref: string): Group | null {
    const id = IdFormatUtils.of().normalizeGroupId(ref);
    if (!id) return null;
    return this.readGroups(root).find((g) => g.id === id) ?? null;
  }

  /**
   * 由记录与组记录推导成员索引。纯函数，判定与视图共用这一份。
   *
   * 派单写着不存在的组号时，不计为组成员（否则组会始终显示缺少成员），
   * 而是记入 `dangling`，由调用方报 `group_missing`。
   */
  groupIndexOf(rows: readonly Dispatch[], groups: readonly Group[]): GroupIndex {
    const byId = new Map(groups.map((g) => [IdFormatUtils.of().normalizeGroupId(g.id), g] as const));
    const members = new Map<string, string[]>();
    const groupOf = new Map<string, string>();
    const dangling: string[] = [];
    for (const g of groups) members.set(IdFormatUtils.of().normalizeGroupId(g.id), []);
    for (const d of rows) {
      const gid = IdFormatUtils.of().normalizeGroupId((d as { group?: unknown }).group);
      if (!gid) continue;
      const list = members.get(gid);
      if (!list) {
        dangling.push(String(d.id));
        continue;
      }
      list.push(String(d.id));
      groupOf.set(String(d.id), gid);
    }
    return {byId, members, groupOf, dangling};
  }

  // 组标题；组不存在时返回空串。
  groupTitleOf(idx: GroupIndex, gid: string): string {
    return idx.byId.get(IdFormatUtils.of().normalizeGroupId(gid))?.title ?? "";
  }
}

export {GROUP_RECORD_STATE};
