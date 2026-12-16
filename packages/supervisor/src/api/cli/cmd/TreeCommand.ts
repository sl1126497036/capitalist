// 任务树命令行：查看、重建与移动派单节点，输出统一经 nodeRef.label 分派。

import {DispatchTreeRules} from "../../../model/rules/DispatchTreeRules";
import {DispatchReadsModel, Dispatch} from "../../../model/record/DispatchReadsModel";
import {PrerequisitesRules} from "../../../model/rules/GroupGraphRules";
import {readFileSync} from "node:fs";
import {PathsModel} from "../../../model/record/PathsModel";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {ForestBuilder} from "../../../service/board/view/ForestBuilder";
import {RebuildTreeRules} from "../../../model/rules/RebuildTreeRules";
import {TreeRebuildService} from "../../../service/loop/TreeRebuildService";
import {DependencyRules} from "../../../model/rules/DependencyRules";
import {GroupOpsModel} from "../../../model/dispatch/GroupOpsModel";
import type {RestructureInput, RestructurePlan} from "../../../model/rules/TreeRestructureRules";
import {TreeRestructureService} from "../../../service/loop/TreeRestructureService";
import {CommandArgs, type Parsed} from "../CommandArgs";
import {NodeRefRules} from "../../../model/rules/NodeRefRules";
import {TreeGroupCommand} from "./TreeGroupCommand";


// 派单/组/进程号显示：统一经 nodeRef.label 分派，不由各命令分别拼 `#` 或补零。
const noOf = (s: string) => NodeRefRules.of().label(s);


const STATE_MARK: Record<string, string> = {
  running: "运行",
  queued: "排",
  waiting: "等",
  review: "审",
  done: "成",
  failed: "败",
  canceled: "消",
};

export class TreeCommand {
  private static instance: TreeCommand | null = null;

  static of(): TreeCommand {
    return (TreeCommand.instance ??= new TreeCommand());
  }

  // 只要任务根：树相关命令不依赖 state / 守卫，记录在就能看。
  private rootOf(p: Parsed): string {
    const root = CommandArgs.of().flagString(p, "root") ?? PathsModel.of().findRoot();
    if (!root) throw new Error("当前目录不在任务根内。初始化命令：capitalist start <目标> --policy <守卫名>");
    return root;
  }

  /**
   * 打印森林。数据取 `buildForestView`（与界面同一份），不重复计算一遍：
   * 命令行与界面的结构不一致会误导排查。
   */
  listTrees(root: string, all = false): number {
    const view = ForestBuilder.of().build(root);
    if (view.empty) {
      process.stdout.write("记录为空，尚无任务树，请先在看板派单。\n");
      return 0;
    }

    const {totals} = view;
    process.stdout.write(
      `多节点：${view.trees.length} 棵树 | ${totals.total} 个派单` +
      `（成 ${totals.done} / 败 ${totals.failed} / 运行 ${totals.running} / 排 ${totals.queued} / 等 ${totals.waiting} / 消 ${totals.canceled}）` +
      ` | 堵 ${totals.blocked}\n`,
    );
    if (view.degraded) process.stdout.write(`降级信息：${view.degraded}\n`);
    process.stdout.write("\n");

    // 默认只显示仍有活动节点的树。
    const live = view.trees.filter((t) => t.alive || t.stats.remaining > 0);
    const done = view.trees.length - live.length;
    const shown = all ? view.trees : live;

    for (const t of shown) {
      const head = `${t.cycle ? "[脏] " : ""}${noOf(t.rootId)}  深 ${t.maxDepth}  剩 ${t.stats.remaining}${t.alive ? "" : "（无活）"}`;
      process.stdout.write(`${head}\n`);
      for (const n of t.nodes) {
        const isGroup = n.kind === "group";
        const mark = isGroup ? "组" : (STATE_MARK[n.state] ?? "?");
        const indent = "  ".repeat(n.depth + 1);
        const progress = isGroup ? `  ${n.groupDone ?? 0}/${n.groupTotal ?? 0} 完成` : "";
        const broken = isGroup && n.groupBroken ? `  [断链 ${noOf(n.groupBroken)}]` : "";
        const stuck = n.stuckOn ? `  ← 等 ${noOf(n.stuckOn)}` : "";
        const block = !isGroup && n.blocked && n.blockedBy !== n.id ? `  [断链 ${noOf(n.blockedBy)}]` : "";
        process.stdout.write(
          `${indent}[${mark}] ${noOf(n.id)} ${TextUtils.oneLine(n.title, 32)}${progress}${broken}${stuck}${block}\n`,
        );
      }
    }
    if (done > 0 && !all) {
      process.stdout.write(`\n另有 ${done} 棵树已全部收尾（历史，加 --all 展开）\n`);
    }

    // 未完工根按“还有剩余节点”统计：`--all` 展开历史树时，已收尾的树不算未完工根。
    const roots = shown.filter((t) => !t.cycle && t.stats.remaining > 0).map((t) => t.rootId);
    process.stdout.write(`\n未完工的根 ${roots.length} 个：${roots.join(" ") || "（无）"}\n`);
    return 0;
  }

  // 打印重建计划（人读版）。
  printPlan(plan: ReturnType<RebuildTreeRules["planRebuild"]>): void {
    process.stdout.write(
      `重建计划：记录 ${plan.stats.total} 行 | 进行中 ${plan.stats.inFlight} | 已完成 ${plan.stats.settled}\n` +
      `将取消 ${plan.stats.cancel} 条、重开 ${plan.stats.reopen} 条、保留 ${plan.stats.keep} 条 | 重建后 ${plan.stats.trees} 棵树\n\n`,
    );

    for (const g of plan.clusters) {
      const flag = g.settledBy ? `已完成于 ${noOf(g.settledBy)}` : `未完成 -> 代表 ${noOf(g.representative)}`;
      process.stdout.write(`· ${TextUtils.oneLine(g.label, 38)}  [${g.members.length} 条] ${flag}\n`);
    }
    process.stdout.write("\n");

    for (const it of plan.items) {
      // 计划中不列出不改记录的处置。
      if (it.action === "keep" || !it.pending) continue;
      const verb = it.action === "cancel" ? "消" : "开";
      const parent = it.parent ? `  -> 父 ${noOf(it.parent)}` : "";
      process.stdout.write(`  ${verb} ${noOf(it.id)}  ${TextUtils.oneLine(it.title, 30)}  ${TextUtils.oneLine(it.reason, 44)}${parent}\n`);
    }

    if (plan.edges.length > 0) {
      const landed = plan.edges.filter((e) => e.child && e.parent);
      if (landed.length > 0) {
        process.stdout.write("\n树边：\n");
        for (const e of landed) {
          process.stdout.write(`  ${noOf(e.child)} ← ${noOf(e.parent)}   ${TextUtils.oneLine(e.why, 60)}\n`);
        }
      }
    }
    for (const w of plan.warnings) process.stdout.write(`\n警告：${w}\n`);
  }

  cmdTree(p: Parsed): number {
    const root = TreeCommand.of().rootOf(p);
    const action = p.positional[0] ?? "list";

    // 组是树结构的一部分：子命令挂在 tree 下，不新增顶层命令（顶层命令表有规模上限）。
    if (action === "group") return TreeGroupCommand.of().cmdTreeGroup(p, root);

    // 单点改挂：`move` 挂到指定父节点，`detach` 摘出为根节点。两者只调整指定派单，不影响整组。
    if (action === "move") return TreeGroupCommand.of().cmdTreeMove(p, root, false);
    if (action === "detach") return TreeGroupCommand.of().cmdTreeMove(p, root, true);

    if (action === "list" || action === "") return TreeCommand.of().listTrees(root, CommandArgs.of().flagBool(p, "all"));

    if (action === "restructure") return TreeCommand.of().cmdTreeRestructure(p, root);

    if (action === "rebuild") {
      const plan = RebuildTreeRules.of().planRebuild(root);
      TreeCommand.of().printPlan(plan);

      if (!CommandArgs.of().flagBool(p, "apply")) {
        process.stdout.write("\n（仅为计划，尚未写入。确认后加 --apply 执行）\n");
        return 0;
      }
      if (plan.stats.cancel === 0 && plan.stats.reopen === 0) {
        process.stdout.write("\n没有需要修改的记录（记录已是目标结构）。\n");
        return 0;
      }
      const r = TreeRebuildService.of().applyRebuild(root, plan);
      process.stdout.write(`\n已落盘：取消 ${r.canceled} 条、重开 ${r.reopened} 条。\n`);
      process.stdout.write(`${"─".repeat(50)}\n`);
      return TreeCommand.of().listTrees(root, CommandArgs.of().flagBool(p, "all"));
    }

    if (action === "next") {
      const rows = DispatchReadsModel.of().readDispatches(root);
      // 组索引必须传：缺少索引时，挂组的派单会被视为“等待一个不存在的前置”，表现为持续等待。
      const gidx = GroupOpsModel.of().groupIndexFrom(root, rows);
      // 暂停中的派单不参与本轮调度，需用户唤醒后重新进入候选。
      const q = DispatchTreeRules.of().openQueue(root)
        .filter((d) => !DispatchReadsModel.of().dispatchPaused(d))
        .filter((d) => DependencyRules.of().isReady(d, rows, gidx));
      if (q.length === 0) {
        process.stdout.write("当前没有可启动的派单（均在等待前置，或已被接管/暂停）。\n");
      } else {
        for (const d of q) {
          const why = PrerequisitesRules.of().parentOf(d) ? `父 ${PrerequisitesRules.of().parentOf(d)}` : "根";
          process.stdout.write(`${String(d.id)}  [${why}]  ${TextUtils.oneLine(String(d.action ?? ""), 40)}\n`);
        }
      }
      const paused = DispatchReadsModel.of().pausedDispatches(root).length;
      if (paused > 0) {
        process.stdout.write(`\n另有 ${paused} 个暂停中的派单，恢复调度后按原状态参与：capitalist resume\n`);
      }
      return 0;
    }

    process.stdout.write(
      "用法：capitalist tree [list] [--all] | capitalist tree rebuild [--apply] | capitalist tree next\n" +
      "      capitalist tree restructure [--apply] [--plan <计划.json>] [--reason <原因>]\n" +
      "      capitalist tree group ls | new <标题> <派单...> | add|rm <#G> <派单...> | attach <#G> <父|none> | cancel <#G>\n" +
      "      capitalist tree move <派单...> --under <父|#G|none> [--reason X]（none 与旧写法 detach 同义：摘出为根）\n",
    );
    return 2;
  }

  // 读 `--plan` 指向的 JSON。只接受对象；字段由规划器逐项校验，本命令不做语义判断。
  private readRestructureInput(file: string): { ok: true; input: RestructureInput } | { ok: false; error: string } {
    let raw = "";
    try {
      raw = readFileSync(file, "utf8");
    } catch (e) {
      return {
        ok: false,
        error: `无法读取计划文件 ${file}：${TextUtils.oneLine(String((e as Error).message ?? e), 120)}`
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return {ok: false, error: `计划文件不是合法 JSON：${TextUtils.oneLine(String((e as Error).message ?? e), 120)}`};
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {ok: false, error: "计划文件最外层必须是对象"};
    }
    return {ok: true, input: parsed as RestructureInput};
  }

  // 打印一份重构计划，供 `--apply` 前核对。
  private printRestructurePlan(plan: RestructurePlan): void {
    process.stdout.write(
      `重构计划：未完工根 ${plan.rootsBefore.length} -> ${plan.rootsAfter.length}` +
      ` | 更正 ${plan.corrections.length} 条 | 被取代 ${plan.superseded.length} 条` +
      ` | 改挂 ${plan.rehangs.length} 条 | 并入 ${plan.memberships.length + (plan.merge?.members.length ?? 0)} 条\n`,
    );
    if (plan.exemptBefore.length > 0) {
      process.stdout.write(`已失败且无后续的根（不计入）：${plan.exemptBefore.join("、")}\n`);
    }
    for (const c of plan.corrections) process.stdout.write(`  更正 ${noOf(c.id)}  ${c.from} -> ${c.to}  ${TextUtils.oneLine(c.why, 60)}\n`);
    for (const s of plan.superseded) process.stdout.write(`  退出 ${noOf(s.id)}  被 ${noOf(s.by)} 取代  ${TextUtils.oneLine(s.why, 60)}\n`);
    for (const r of plan.rehangs) {
      process.stdout.write(`  改挂 ${noOf(r.id)}  ${r.from ? noOf(r.from) : "（根）"} -> ${r.to ? noOf(r.to) : "（根）"}  ${TextUtils.oneLine(r.why, 56)}\n`);
    }
    for (const m of plan.memberships) process.stdout.write(`  入组 ${noOf(m.id)} -> ${m.group}  ${TextUtils.oneLine(m.why, 60)}\n`);
    if (plan.merge) {
      process.stdout.write(
        `  合并 ${plan.merge.mode === "create" ? "新建分组" : plan.merge.group} <- ${plan.merge.members.map(noOf).join("、") || "（无）"}\n`,
      );
    }
    for (const w of plan.warnings) process.stdout.write(`  警告：${w}\n`);
    for (const e of plan.errors) process.stdout.write(`  拒绝 ${e.id ? noOf(e.id) : "（整条派单）"}：${e.reason}\n`);
  }

  /**
   * `capitalist tree restructure`：冻结 -> 核对并更正 -> 合并 -> 核对后放行。
   *
   * 默认只打印计划；`--apply` 才执行完整的冻结到放行，并写 `ledger/restructure.jsonl`。
   */
  private cmdTreeRestructure(p: Parsed, root: string): number {
    const planFile = CommandArgs.of().flagString(p, "plan");
    let input: RestructureInput = {};
    if (planFile) {
      const read = TreeCommand.of().readRestructureInput(planFile);
      if (!read.ok) {
        process.stdout.write(`${read.error}\n`);
        return 2;
      }
      input = read.input;
    }
    const r = TreeRestructureService.of().runRestructure(root, {
      apply: CommandArgs.of().flagBool(p, "apply"),
      by: "cli",
      reason: CommandArgs.of().flagString(p, "reason") ?? "任务树重构",
      input,
    });
    TreeCommand.of().printRestructurePlan(r.plan);

    if (r.dry) {
      process.stdout.write("\n（仅为计划，未冻结、未写入。确认后加 --apply 执行）\n");
      return r.ok ? 0 : 1;
    }
    if (r.freeze) {
      process.stdout.write(
        `\n冻结：${r.freeze.workers.length} 个进程已退回队列` +
        `${r.freeze.wait_timeout ? "（等待退出超时，已记录）" : ""}；` +
        `暂停开关：${r.verification?.pause_switch ?? "off"}\n`,
      );
    }
    if (r.verification) {
      const v = r.verification;
      process.stdout.write(
        `核对：未完工根 ${r.plan.rootsBefore.length} -> ${r.record?.roots_after.length ?? 0}` +
        ` | 已收尾结论未变 ${v.settled_preserved ? "是" : "否"}` +
        ` | 冻结期新进程 ${v.violations.length} 个\n`,
      );
      for (const bad of v.violations) process.stdout.write(`  违规：${bad}\n`);
    }
    if (r.record) {
      process.stdout.write(
        `记录：${r.recordPath}（状态更正 ${r.record.corrections.length} 条、改挂 ${r.record.rehangs.length} 条、` +
        `并入 ${r.record.memberships.length} 条）\n`,
      );
    }
    if (!r.ok) {
      process.stdout.write(`重构未通过核对：${r.error || "见上面的拒绝原因"}\n`);
      return 1;
    }
    process.stdout.write("已解冻放行。\n");
    return 0;
  }
}


// 供测试直接引用，避免为了断言再去解析 stdout。
export const __testing = {
  listTrees: TreeCommand.of().listTrees,
  printPlan: TreeCommand.of().printPlan,
  readAll: (root: string): Dispatch[] => DispatchReadsModel.of().readDispatches(root),
  forest: (root: string) => DispatchTreeRules.of().dispatchForest(DispatchReadsModel.of().readDispatches(root)),
};
