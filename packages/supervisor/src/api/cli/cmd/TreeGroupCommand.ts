/** `capitalist tree group`：组的查看与结构变更（组是树结构的一部分，因此挂在 tree 下，不在顶层新增分支）。
 *  改结构一律走 `model/dispatch/treeOps`，本文件只解析参数与打印；成员父一致、成环、取消等校验不在本文件重写。 */

import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {IdFormatUtils} from "../../../kernel/util/IdFormatUtils";
import {NodeRefRules} from "../../../model/rules/NodeRefRules";
import {GroupsModel} from "../../../model/record/GroupsModel";
import {GroupOpsModel} from "../../../model/dispatch/GroupOpsModel";
import {GROUP_STATE, GroupGraphRules} from "../../../model/rules/GroupGraphRules";
import {LoopTreeService, type TreeChangeResult} from "../../../service/loop/LoopTreeService";
import {ThreadNoService} from "../../../service/usage/ThreadNoService";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {CommandArgs, type Parsed} from "../CommandArgs";

export class TreeGroupCommand {
  private static instance: TreeGroupCommand | null = null;

  static of(): TreeGroupCommand {
    return (TreeGroupCommand.instance ??= new TreeGroupCommand());
  }

  /**
   * 将命令行里的引用解析成派单 id。
   *
   * 编号换算统一走 `dispatchOfRef`（与看板按号操作、调度挂依赖同一入口）：任务号取
   * 派单序最大的派单，旧格式派单回查历史编号表。不能另按“编号表值 + 字符串前缀”匹配：
   * 旧格式派单的裸号是补零形态（`07`），`"07".startsWith("7-")` 为假，按号会定位不到。
   *
   * 排结构要能指向已经结束的派单，故不按状态过滤。
   */
  resolveIds(
    root: string,
    toks: readonly string[],
  ): { ids: string[]; errors: string[] } {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const ids: string[] = [];
    const errors: string[] = [];
    for (const tok of toks) {
      const r = NodeRefRules.of().parseRef(tok);
      // 组号不是派单；历史 `D-` 号与会话键不是编号形态，本命令只接受编号与派单 id。
      if (r.kind === "group" || r.kind === "other") {
        errors.push(`“${tok}”不是派单编号：用 #任务号 或派单 id`);
        continue;
      }
      const hit = ThreadNoService.of().dispatchOfRef(root, tok, {rows, anyStatus: true});
      if (hit) {
        ids.push(String(hit.id));
        continue;
      }
      errors.push(r.kind === "task-no" ? `任务 ${tok} 没有对应的派单` : `派单 ${tok} 不在记录里`);
    }
    return {ids: [...new Set(ids)], errors};
  }

  private printGroups(root: string): number {
    const groups = GroupsModel.of().readGroups(root);
    if (groups.length === 0) {
      process.stdout.write("暂无分组。将并行派单归入一组：capitalist tree group new <标题> #03 #04\n");
      return 0;
    }
    const rows = DispatchReadsModel.of().readDispatches(root);
    const idx = GroupsModel.of().groupIndexOf(rows, groups);
    for (const g of groups) {
      const st = GroupGraphRules.of().groupStatusOf(g.id, rows, idx);
      if (!st) continue;
      const head =
        `${IdFormatUtils.of().groupNoLabel(g.id)} ${TextUtils.oneLine(g.title, 32)}  ` +
        `${st.done}/${st.total} 完成 | ${GroupGraphRules.of().groupStateWord(st.state)}` +
        (st.brokenAt ? ` | 断链 ${st.brokenAt}` : "");
      process.stdout.write(`${head}\n`);
      const byId = new Map(rows.map((d) => [String(d.id), d] as const));
      for (const m of idx.members.get(g.id) ?? []) {
        const d = byId.get(m);
        const mark = d ? String(d.status ?? "") : "（已归档）";
        const mine = st.brokenAt === m ? "  ← 断链" : "";
        process.stdout.write(`  ${m}  ${mark}${mine}\n`);
      }
      const settled = GroupGraphRules.of().groupSettled(g.id, rows, idx);
      if (!settled.settled && settled.pending.length > 0) {
        process.stdout.write(`  待完成：${settled.pending.join("、")}\n`);
      }
      /*
       * 卡在等待或断链时给出下一步。只列待完成号不够，用户看不出应重派、应作废，
       * 还是应放弃整组；三条路径影响的范围不同，必须写明。
       */
      if (!settled.settled && (st.state === GROUP_STATE.waiting || st.state === GROUP_STATE.blocked)) {
        const first = st.pending[0] ?? st.failed[0] ?? "";
        process.stdout.write(
          `  下一步：重派成员请使用看板的重试按钮；放弃成员：capitalist cancel ${first}；` +
          `放弃整组：capitalist tree group cancel ${IdFormatUtils.of().groupNoLabel(g.id)}\n`,
        );
      }
    }
    return 0;
  }

  // `capitalist tree group ...` 入口。返回进程退出码。
  // `tree group new`：先建组再挂成员，成员挂载失败时组保留（空组不参与判定）。
  private groupNew(root: string, rest: string[]): number {
    const title = rest[0] ?? "";
    if (!title) {
      process.stdout.write("用法：capitalist tree group new <组标题> <派单...>\n");
      return 2;
    }
    const {ids, errors} = TreeGroupCommand.of().resolveIds(root, rest.slice(1));
    if (errors.length > 0) {
      process.stdout.write(`未建组：${errors.join("；")}\n`);
      return 2;
    }
    if (ids.length < 2) {
      process.stdout.write("未建组：至少需要两条派单才能分组。单条派单请直接挂到父节点。\n");
      return 2;
    }
    /*
     * 先建组再挂成员：`assignGroup` 要校验组存在，空组是合法中间态。
     * 若成员挂载被拒（父节点不一致），组仍会建立但无成员。空组不参与任何判定，`group ls` 里如实显示 0/N。
     */
    const created = GroupsModel.of().issueGroupNo(root, {title, created_by: "user"});
    if (!created.ok) {
      process.stdout.write(`未建组：${created.error}\n`);
      return 1;
    }
    const r = LoopTreeService.of().assignGroup(root, ids, created.group.id);
    if (!r.ok) {
      process.stdout.write(
        `组 ${IdFormatUtils.of().groupNoLabel(created.group.id)} 已建立，但成员挂载失败：\n` +
        r.errors.map((e) => `  ${e.id}：${e.reason}`).join("\n") +
        "\n成员父节点需一致；先 tree group attach 统一父节点，再加成员。\n",
      );
      return 1;
    }
    process.stdout.write(`已建组 ${IdFormatUtils.of().groupNoLabel(created.group.id)} ${title}：${r.changed.join("、")}\n`);
    return 0;
  }

  // `tree group add|rm`：移出组用空组号，`assignGroup` 对空值即删除 `group` 字段。
  private groupMembers(root: string, sub: "add" | "rm", rest: string[], gid: string): number {
    const {ids, errors} = TreeGroupCommand.of().resolveIds(root, rest.slice(1));
    if (errors.length > 0) {
      process.stdout.write(`未改动：${errors.join("；")}\n`);
      return 2;
    }
    const r = LoopTreeService.of().assignGroup(root, ids, sub === "add" ? gid : "");
    if (!r.ok) {
      process.stdout.write(`未改动：\n${r.errors.map((e) => `  ${e.id}：${e.reason}`).join("\n")}\n`);
      return 1;
    }
    process.stdout.write(`${sub === "add" ? "已加入" : "已移出"} ${IdFormatUtils.of().groupNoLabel(gid)}：${r.changed.join("、")}\n`);
    return 0;
  }

  // `tree group attach`：整组成员统一改挂到同一父节点。
  private groupAttach(p: Parsed, root: string, rest: string[], gid: string): number {
    const target = rest[1] ?? "";
    if (!target) {
      process.stdout.write("用法：capitalist tree group attach <#G组号> <父节点|none>\n");
      return 2;
    }
    const rows = DispatchReadsModel.of().readDispatches(root);
    const idx = GroupOpsModel.of().groupIndexFrom(root, rows);
    const members = idx.members.get(gid) ?? [];
    if (members.length === 0) {
      process.stdout.write(`${IdFormatUtils.of().groupNoLabel(gid)} 没有成员，无需改挂。\n`);
      return 2;
    }
    const reason = CommandArgs.of().flagString(p, "reason") || "命令行统一改挂整组";
    const r = LoopTreeService.of().reassignParent(root, members, /^(none|无)$/i.test(target) ? "" : target, reason);
    if (!r.ok) {
      process.stdout.write(`未改动：\n${r.errors.map((e) => `  ${e.id}：${e.reason}`).join("\n")}\n`);
      return 1;
    }
    if (r.changed.length === 0) {
      process.stdout.write(`没有改动：${IdFormatUtils.of().groupNoLabel(gid)} 的成员已经在目标位置\n`);
      return 0;
    }
    const others = r.unchanged?.length ? `（其余 ${r.unchanged.length} 个成员已在目标位置）` : "";
    process.stdout.write(`已将 ${IdFormatUtils.of().groupNoLabel(gid)} 的 ${r.changed.length} 个成员改挂到 ${target}${others}\n`);
    return 0;
  }

  // `tree group cancel`：取消组，挂在组下的派单按已收尾放行。
  private groupClose(root: string, gid: string): number {
    const r = LoopTreeService.of().closeGroup(root, gid, "命令行取消");
    if (!r.ok) {
      process.stdout.write(`未改动：${r.errors.map((e) => e.reason).join("；")}\n`);
      return 1;
    }
    process.stdout.write(`已取消 ${IdFormatUtils.of().groupNoLabel(gid)}：挂在组下的派单按已收尾放行。\n`);
    return 0;
  }

  private printGroupUsage(): number {
    process.stdout.write(
      "用法：capitalist tree group ls\n" +
      "      capitalist tree group new <组标题> <派单...>\n" +
      "      capitalist tree group add|rm <#G组号> <派单...>\n" +
      "      capitalist tree group attach <#G组号> <父节点|none>\n" +
      "      capitalist tree group cancel <#G组号>（close 是旧名）\n",
    );
    return 2;
  }

  cmdTreeGroup(p: Parsed, root: string): number {
    const sub = p.positional[1] ?? "ls";
    const rest = p.positional.slice(2);

    if (sub === "ls" || sub === "list") return TreeGroupCommand.of().printGroups(root);
    if (sub === "new") return TreeGroupCommand.of().groupNew(root, rest);

    const gid = IdFormatUtils.of().normalizeGroupId(rest[0] ?? "");
    if (!gid) {
      process.stdout.write(`用法：capitalist tree group ${sub} <#G组号> ...\n`);
      return 2;
    }

    if (sub === "add" || sub === "rm") return TreeGroupCommand.of().groupMembers(root, sub, rest, gid);
    if (sub === "attach") return TreeGroupCommand.of().groupAttach(p, root, rest, gid);
    if (sub === "cancel" || sub === "close") return TreeGroupCommand.of().groupClose(root, gid);
    return TreeGroupCommand.of().printGroupUsage();
  }

  // 改挂结果一行：没有改动时如实说明；部分改动时注明其余已在目标位置。
  private moveResultLine(r: TreeChangeResult, toRoot: boolean, target: string): string {
    if (r.changed.length === 0) {
      return toRoot ? "没有改动：派单已经在根节点\n" : `没有改动：这些派单已经挂在 ${target} 下\n`;
    }
    const rest = r.unchanged?.length ? `（其余 ${r.unchanged.length} 条已在目标位置）` : "";
    return toRoot
      ? `已将 ${r.changed.length} 条派单移出为根节点${rest}\n`
      : `已将 ${r.changed.length} 条派单改挂到 ${target}${rest}\n`;
  }

  /**
   * 解析改挂目标：`--under none|无` 与 `detach` 同义，摘出为根节点，返回空串。
   * `--under` 也接受派单编号，在本方法内换算成记录 id；参数缺失或解析失败时打印原因并给出退出码。
   */
  private resolveUnder(
    p: Parsed,
    root: string,
    detach: boolean,
  ): {ok: true; toRoot: boolean; target: string} | {ok: false; code: number} {
    const underArg = CommandArgs.of().flagString(p, "under") ?? "";
    if (detach || /^(none|无)$/i.test(underArg.trim())) return {ok: true, toRoot: true, target: ""};
    if (!underArg) {
      process.stdout.write("未改动：改挂须指定 --under <父节点|#G组号|none>；none 表示摘出为根节点\n");
      return {ok: false, code: 2};
    }
    if (IdFormatUtils.of().normalizeGroupId(underArg)) return {ok: true, toRoot: false, target: underArg};

    const hit = TreeGroupCommand.of().resolveIds(root, [underArg]);
    if (hit.ids.length === 0) {
      const why = hit.errors.length ? `父节点“${underArg}”未解析成功（${hit.errors.join("；")}）` : `未找到父节点“${underArg}”`;
      process.stdout.write(`未改动：${why}。\n`);
      return {ok: false, code: 1};
    }
    return {ok: true, toRoot: false, target: hit.ids[0] ?? ""};
  }

  /**
   * `capitalist tree move` / `tree detach`：单点或成批改挂父节点（`group attach` 作用于整组，本命令作用于指定派单）。
   * `--under none` 与 `tree detach` 同义：摘出为根节点。
   * 组内成员不能单点改挂——成员父不一致会让组在树上失去位置；遇到时拒绝并给出两条处理路径，不自动升级为整组变更。
   */
  cmdTreeMove(p: Parsed, root: string, detach: boolean): number {
    const toks = p.positional.slice(1).filter((x) => !x.startsWith("-"));
    if (toks.length === 0) {
      process.stdout.write(
        detach
          ? "用法：capitalist tree detach <派单...>\n"
          : "用法：capitalist tree move <派单...> --under <父节点|#G组号|none> [--reason X]\n",
      );
      return 2;
    }
    const {ids, errors} = TreeGroupCommand.of().resolveIds(root, toks);
    if (errors.length > 0) {
      process.stdout.write(`未改动：\n${errors.map((e) => `  ${e}`).join("\n")}\n`);
      return 1;
    }

    // 组内成员单点改挂会拆散组：先拦下来，给出整组改挂与移出组两条路径。
    const rows = DispatchReadsModel.of().readDispatches(root);
    const idx = GroupOpsModel.of().groupIndexFrom(root, rows);
    const split = ids
      .map((id) => ({id, gid: idx.groupOf.get(id) ?? ""}))
      .filter((x) => x.gid !== "");
    if (split.length > 0) {
      process.stdout.write(
        `未改动：\n${split.map((s) => `  ${s.id} 是 ${IdFormatUtils.of().groupNoLabel(s.gid)} 的成员`).join("\n")}\n` +
        `  改整组位置：capitalist tree group attach ${IdFormatUtils.of().groupNoLabel(split[0]?.gid ?? "")} <父节点>\n` +
        `  先移出组：capitalist tree group rm ${IdFormatUtils.of().groupNoLabel(split[0]?.gid ?? "")} ${split.map((s) => s.id).join(" ")}\n`,
      );
      return 1;
    }

    const under = TreeGroupCommand.of().resolveUnder(p, root, detach);
    if (!under.ok) return under.code;
    const reason = CommandArgs.of().flagString(p, "reason") || (under.toRoot ? "命令行摘出为根节点" : "命令行改挂");

    const r = LoopTreeService.of().reassignParent(root, ids, under.target, reason);
    if (!r.ok) {
      process.stdout.write(`未改动：\n${r.errors.map((e) => `  ${e.id}：${e.reason}`).join("\n")}\n`);
      return 1;
    }
    process.stdout.write(TreeGroupCommand.of().moveResultLine(r, under.toRoot, under.target));
    return 0;
  }
}
