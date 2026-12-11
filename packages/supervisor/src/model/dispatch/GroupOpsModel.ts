/** 组操作的唯一门面：建组、入组、将下游挂到组上。这三件事均要读组记录、校验成员父节点一致、拒绝成环，
 *  散在调度主循环里就会三处各判定一次，判错时下游会在成员未完成时启动且不留记录。
 *  三条硬约束：组号一律经 `normalizeGroupId` 归一（`#G01` 与 `G1` 同组）；同组成员必须共享同一父节点；
 *  挂到已取消（`canceled`）的组一律拒绝。 */

import {DispatchTreeRules} from "../rules/DispatchTreeRules";
import {DispatchReadsModel, Dispatch} from "../record/DispatchReadsModel";
import {PrerequisitesRules} from "../rules/GroupGraphRules";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
import {IdMapModel} from "../record/IdMapModel";
import {GROUP_RECORD_STATE, type GroupIndex, GroupsModel} from "../record/GroupsModel";

// 派单指令里的分组声明。
export type GroupSpec =
// 新建一个组，本派单作为第一个成员。
  | { mode: "new"; title: string }
  // 加入已有组。`id` 已归一（`G1`）。
  | { mode: "join"; id: string }
  // 明确不属于任何组。与“未写”同义，保留是为了让提示词能显式表达。
  | { mode: "none" };

export class GroupOpsModel {
  private static instance: GroupOpsModel | null = null;

  static of(): GroupOpsModel {
    return (GroupOpsModel.instance ??= new GroupOpsModel());
  }

  /**
   * 将指令里的 `GROUP:` 取值解析成规格。
   *
   * 接受三种写法：`new <标题>`、`#G1` / `G1` / `G01`、`none`。
   * 无法识别的写法返回 `null`，由调用方拒绝。不作推测：推测可能将派单归入错误的组。
   */
  parseGroupSpec(raw: unknown): GroupSpec | null {
    const t = String(raw ?? "").trim();
    if (!t) return null;
    if (/^(none|no|无|-|—)$/i.test(t)) return {mode: "none"};
    const m = /^new\s+(.+)$/i.exec(t);
    if (m) {
      const title = String(m[1] ?? "").trim();
      return title ? {mode: "new", title} : null;
    }
    const id = IdFormatUtils.of().normalizeGroupId(t);
    if (id) return {mode: "join", id};
    return null;
  }

  // 组索引：调用方已有记录时传入，避免同一次判定读两遍盘。
  groupIndexFrom(root: string, rows: readonly Dispatch[]): GroupIndex {
    return GroupsModel.of().groupIndexOf(rows, GroupsModel.of().readGroups(root));
  }

  /**
   * 新建组并返回组号。
   *
   * 取号失败（锁被占用、记录不可写）时返回原因，由调用方拒绝整个派单。不完整状态更难排查：
   * 派单建成却无组，重派时继承不到组，树结构也不显示缺失。
   */
  openGroup(
    root: string,
    input: { title: string; createdBy?: string | undefined },
  ): { ok: true; id: string } | { ok: false; error: string } {
    const made = GroupsModel.of().issueGroupNo(root, {
      title: input.title,
      ...(input.createdBy ? {created_by: input.createdBy} : {}),
    });
    if (!made.ok) return {ok: false, error: `建组失败：${made.error}`};
    return {ok: true, id: made.group.id};
  }

  /**
   * 加入已有组，并校验成员父节点一致。
   *
   * @param parentId 本派单将要落入的父节点（空串表示根）。
   * @returns 归一后的组号；拒绝时给出可操作的修正指引。
   */
  joinGroup(
    root: string,
    ref: string,
    input: { parentId: string; rows: readonly Dispatch[]; idx?: GroupIndex | undefined },
  ): { ok: true; id: string } | { ok: false; error: string } {
    const id = IdFormatUtils.of().normalizeGroupId(ref);
    if (!id) return {ok: false, error: `“${ref}”不是组号：写成 #G01 或 GROUP: new <组标题>`};
    const group = GroupsModel.of().resolveGroupRef(root, id);
    if (!group) {
      return {
        ok: false,
        error:
          `分组 ${id} 不存在：先建组（GROUP: new <组标题>），或核对组号后重发。`,
      };
    }
    if (String(group.state ?? "") === GROUP_RECORD_STATE.canceled) {
      return {
        ok: false,
        error: `分组 ${id} 已取消：不能作为前置。改挂仍在推进的前置，或新建一个组后重试。`,
      };
    }
    const idx = input.idx ?? GroupOpsModel.of().groupIndexFrom(root, input.rows);
    const conflict = GroupOpsModel.of().parentConflictOf(id, input.parentId, input.rows, idx);
    if (conflict) {
      return {
        ok: false,
        error:
          `分组 ${id} 的成员父节点为 ${conflict}，本派单将挂载到 ${input.parentId || "（根）"}。` +
          `同一组成员必须共享父节点。` +
          `执行 tree group attach ${id} <父节点> 改挂整组，或不加入该组。`,
      };
    }
    return {ok: true, id};
  }

  /**
   * 执行一条 `GROUP:` 声明，返回本派单应落的组号（空串表示不属于任何组）。
   *
   * 建组与入组均带校验：建组失败（取号锁、记录不可写）与入组被拒（组不存在、已取消、
   * 成员父节点不一致）均会拒绝整个派单。派单建成却无组，重派时继承不到组，树结构也不会显示缺失。
   *
   * 调用方传入的 `parentId` 是已解析的父节点（派单 id 或组号），成员父节点一致性
   * 需要据此比对；解析父节点的顺序由调用方决定，本函数不读引用。
   */
  applyGroupDecl(
    root: string,
    decl: unknown,
    input: { parentId: string; rows: readonly Dispatch[]; createdBy?: string },
  ): { ok: true; id: string } | { ok: false; error: string } {
    // 记录里存的是结构；手写记录可能保留原文，两种均认可。
    const spec = typeof decl === "string" ? GroupOpsModel.of().parseGroupSpec(decl) : (decl as GroupSpec | null | undefined);
    if (!spec || spec.mode === "none") return {ok: true, id: ""};
    if (spec.mode === "new") {
      const made = GroupOpsModel.of().openGroup(root, {title: spec.title, createdBy: input.createdBy ?? "llm"});
      if (!made.ok) return {ok: false, error: made.error};
      return {ok: true, id: made.id};
    }
    const joined = GroupOpsModel.of().joinGroup(root, spec.id, {parentId: input.parentId, rows: input.rows});
    if (!joined.ok) return {ok: false, error: joined.error};
    return {ok: true, id: joined.id};
  }

  /**
   * 解析 `PARENT:` 指向的节点：先按派单找，再按组找。差别在语义而非写法——挂派单是「等待该派单完成」，
   * 挂组是「等待整组完成」，因此拒绝文案必须分开（父派单找不到时提示补派单，组号找不到时提示建组），
   * 混成一句会让调用方补错内容。
   * `resolveDispatch` 由调用方传入：编号到记录 id 的换算要查编号表，属于带 IO 的解析，本模块不读盘。
   */
  resolveParentNode(
    root: string,
    tok: string,
    reason: string,
    rows: readonly Dispatch[],
    resolveDispatch: (tok: string) => Dispatch | undefined,
  ): { ok: true; id: string; asGroup: boolean } | { ok: false; error: string } {
    const hit = resolveDispatch(tok);
    if (hit) {
      // 传全量记录：`checkTreeEdge` 的成环检测要看父子链，只传父派单会漏判。
      const chk = DispatchTreeRules.of().checkTreeEdge(rows as Dispatch[], String(hit.id), reason);
      if (!chk.ok) return {ok: false, error: chk.reason};
      return {ok: true, id: String(hit.id), asGroup: false};
    }
    if (!IdFormatUtils.of().normalizeGroupId(tok)) {
      return {
        ok: false,
        error: `PARENT 里的父派单“${tok}”不存在：先派父节点，或核对编号后重发。`,
      };
    }
    const gchk = GroupOpsModel.of().checkGroupPrerequisite(root, tok);
    if (!gchk.ok) return {ok: false, error: gchk.error};
    if (!String(reason ?? "").trim()) {
      return {
        ok: false,
        error: "声明了分组前置但未写 PARENT_REASON：说明为何必须等整组完成（一两句），否则无法判定该边是否成立",
      };
    }
    return {ok: true, id: gchk.id, asGroup: true};
  }

  /**
   * 组内成员父节点是否一致。返回已有成员使用的父节点（不一致时给出该值），一致或组为空返回空串。
   *
   * 这条校验只在“入组”时做。建组时第一个成员作为基准，后续成员逐个对齐。
   */
  parentConflictOf(
    groupId: string,
    parentId: string,
    rows: readonly Dispatch[],
    idx: GroupIndex,
  ): string {
    const key = IdFormatUtils.of().normalizeGroupId(groupId);
    if (!key) return "";
    const members = idx.members.get(key) ?? [];
    const byId = new Map(rows.map((d) => [String(d.id), d] as const));
    const want = String(parentId ?? "").trim();
    for (const m of members) {
      const d = byId.get(m);
      // 成员已归档或手动删除：无法比对父节点，跳过。
      if (!d) continue;
      const have = PrerequisitesRules.of().parentOf(d);
      if (have !== want) return have || "（根）";
    }
    return "";
  }

  /**
   * 校验“将下游挂到组上”是否成立，返回归一后的组号。
   *
   * 只做三件事：组号合法、组存在、组未取消。创建新派单时不会成环：
   * 新派单的 id 刚分配，任何既有父链均不包含该 id。
   */
  checkGroupPrerequisite(
    root: string,
    ref: string,
  ): { ok: true; id: string } | { ok: false; error: string } {
    const id = IdFormatUtils.of().normalizeGroupId(ref);
    if (!id) return {ok: false, error: `“${ref}”不是组号：写成 #G01 或 GROUP: new <组标题>`};
    const group = GroupsModel.of().resolveGroupRef(root, id);
    if (!group) {
      return {
        ok: false,
        error: `PARENT 里的分组 ${id} 不存在：先建组（GROUP: new <组标题>），或核对组号后重发。`,
      };
    }
    if (String(group.state ?? "") === GROUP_RECORD_STATE.canceled) {
      return {
        ok: false,
        error: `分组 ${id} 已取消：不能作为前置。改挂仍在推进的前置，或新建一个组后重试。`,
      };
    }
    return {ok: true, id};
  }
}
