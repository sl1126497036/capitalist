/** 安装与卸载的交互式选择：只在交互终端显示菜单；脚本、CI、管道与显式 `--agent` 调用不显示，回落到自动探测。
 *  同族宿主合并为一个菜单项：各宿主分别写入各自的配置目录，共用同一套 hook 协议与登录态。
 *  菜单与提示按 `Lang` 选定的语言输出，中英文逐条对应；中文是原文，英文按英文语序另写。 */

import {createInterface} from "node:readline/promises";


import type {HostId} from "../agent/ContractGateway";
import {AgentRegistry} from "../agent/AgentRegistry";
import {Lang} from "../../kernel/Lang";
import {VERSION} from "../../model/VersionModel";
import {InstallRunner} from "./InstallRunner";


// 字符画横幅。只在交互安装 / 卸载时打印，管道与 CI 的输出里不出现。
export const BANNER = [
  "  ____      _      ____    ___   _____      _      _       ___   ____    _____",
  " / ___|    / \\    |  _ \\  |_ _| |_   _|    / \\    | |     |_ _| / ___|  |_   _|",
  "| |       / _ \\   | |_) |  | |    | |     / _ \\   | |      | |  \\___ \\    | |",
  "| |___   / ___ \\  |  __/   | |    | |    / ___ \\  | |___   | |   ___) |   | |",
  " \\____| /_/   \\_\\ |_|     |___|   |_|   /_/   \\_\\ |_____| |___| |____/    |_|",
].join("\n");


// 菜单项。一个菜单项对应一个或多个宿主实现。
export interface AgentGroup {
  readonly label: string;
  readonly ids: readonly HostId[];
}


// 菜单选择结果。`cancel` 表示取消选择，`retry` 表示输入无法识别。
type Selection =
  | { kind: "cancel" }
  | { kind: "agents"; ids: HostId[] }
  | { kind: "retry" };


// 选择来源的解析入参。
export interface ResolveAgentsOptions {
  action: "install" | "uninstall";
  // `--agent` 的原始取值，多个以逗号分隔。
  explicit?: string | undefined;
  // `--all`：不动菜单，直接选全部可安装宿主。
  all?: boolean;
  // 是否允许弹菜单。非交互终端、`--dry-run` 由调用方决定。
  interactive: boolean;
  root: string;
}

export class PromptGateway {
  private static instance: PromptGateway | null = null;

  static of(): PromptGateway {
    return (PromptGateway.instance ??= new PromptGateway());
  }

  /**
   * 参与选择的宿主分组。
   *
   * 按 `family` 聚合：同族宿主共用登录态与 hook 协议，菜单中合并为一项。未声明 `family`
   * 的 impl 以 `id` 单独成组。标签与 id 均从 impl 读取，新增宿主时添加对应 impl。
   *
   * 菜单仅列出具备项目级配置路径的宿主。缺少该路径时，安装会使本机每次工具调用均
   * 触发进程；此类宿主可通过 `--agent <id>` 显式指定。
   */
  buildAgentGroups(): AgentGroup[] {
    const buckets = new Map<string, { labels: string[]; ids: HostId[] }>();
    for (const impl of AgentRegistry.of().all()) {
      if (!impl.install || impl.projectLocal !== true) continue;
      const key = impl.family ?? impl.id;
      const bucket = buckets.get(key);
      if (bucket) {
        bucket.labels.push(impl.label);
        bucket.ids.push(impl.id);
      } else {
        buckets.set(key, {labels: [impl.label], ids: [impl.id]});
      }
    }
    return [...buckets.values()].map((bucket) => ({
      label: bucket.labels.join(" / "),
      ids: bucket.ids,
    }));
  }

  // 可安装的宿主 id，按注册表顺序。
  private installableIds(): HostId[] {
    return AgentRegistry.of().all()
      .filter((impl) => Boolean(impl.install) && impl.projectLocal === true)
      .map((impl) => impl.id);
  }

  /**
   * 解析一行输入。
   *
   * 接受编号，编号之间可用空格、逗号、中文逗号或顿号分隔；也可输入 `all` / `全部` 全选。
   * 直接回车或输入 `0` / `q` / `quit` / `取消` 均按取消处理。
   */
  private parseSelection(raw: string): Selection {
    const text = raw.trim().toLowerCase();
    if (!text || text === "0" || text === "q" || text === "quit" || text === "取消") {
      return {kind: "cancel"};
    }
    const allIndex = String(AGENT_GROUPS.length + 1);
    if (text === allIndex || text === "all" || text === "全部") {
      return {kind: "agents", ids: AGENT_GROUPS.flatMap((group) => [...group.ids])};
    }
    const picks = text.split(/[\s,，、]+/).filter(Boolean);
    const ids: HostId[] = [];
    for (const pick of picks) {
      if (!/^\d+$/.test(pick)) return {kind: "retry"};
      const group = AGENT_GROUPS[Number(pick) - 1];
      if (!group) return {kind: "retry"};
      for (const id of group.ids) if (!ids.includes(id)) ids.push(id);
    }
    return ids.length > 0 ? {kind: "agents", ids} : {kind: "retry"};
  }

  // 判断分组是否已安装：组内任一宿主存在自有条目即视为已安装。
  private groupInstalled(group: AgentGroup, root: string): boolean {
    return group.ids.some((id) => {
      const impl = AgentRegistry.of().all().find((candidate) => candidate.id === id);
      return impl ? InstallRunner.of().hostInstalled(impl, root) : false;
    });
  }

  /**
   * 渲染菜单并读取选择。
   *
   * @returns 选中的宿主 id；用户取消时返回 null。
   */
  async pickAgents(opts: {
    action: "install" | "uninstall";
    root: string;
  }): Promise<HostId[] | null> {
    const lang = Lang.of();
    const isInstall = opts.action === "install";
    const last = AGENT_GROUPS.length + 1;
    // 缩进统一两格：标题、版本行、选项、输入提示同基准。
    const lines: string[] = ["", BANNER, ""];
    if (VERSION) lines.push(`  capitalist ${VERSION}`);
    // 标题整句给出：中英文语序不同，只替换动词会写出半截英文。
    const headline = isInstall
      ? lang.t(
        "Choose the hosts to install (multiple choices allowed; separate numbers with commas or spaces)",
        "选择要安装的宿主（可多选，编号之间用空格或逗号分隔）",
      )
      : lang.t(
        "Choose the hosts to uninstall (multiple choices allowed; separate numbers with commas or spaces)",
        "选择要卸载的宿主（可多选，编号之间用空格或逗号分隔）",
      );
    lines.push("", `  ${headline}`, "");
    // 标签按最大宽度加 2 补齐，最短与最长标签同标记至少隔 4 个空格，标记列保持对齐。
    const labelWidth = Math.max(...AGENT_GROUPS.map((group) => group.label.length));
    const mark = lang.t("✓ installed", "✓ 已安装");
    AGENT_GROUPS.forEach((group, index) => {
      const installed = PromptGateway.of().groupInstalled(group, opts.root) ? mark : "";
      lines.push(`  ${index + 1}) ${group.label.padEnd(labelWidth + 2, " ")}  ${installed}`.trimEnd());
    });
    const allLabel = isInstall ? lang.t("Install all hosts", "全部安装") : lang.t("Uninstall all hosts", "全部卸载");
    lines.push(`  ${last}) ${allLabel}`);
    lines.push(`  0) ${lang.t("Cancel", "取消")}`);
    lines.push("");
    process.stdout.write(`${lines.join("\n")}\n`);

    const rl = createInterface({input: process.stdin, output: process.stdout});
    const prompt = `  ${lang.t(`Select a number [0-${last}]: `, `请输入编号 [0-${last}]：`)}`;
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const raw = await rl.question(prompt);
        const picked = PromptGateway.of().parseSelection(raw);
        if (picked.kind === "cancel") return null;
        if (picked.kind === "agents") return picked.ids;
        process.stdout.write(`  ${lang.t("Unrecognized number; try again.", "编号无法识别，请重新输入。")}\n`);
      }
      process.stdout.write(`  ${lang.t("Three invalid entries in a row; canceled.", "连续三次输入无效，已取消。")}\n`);
      return null;
    } finally {
      rl.close();
    }
  }

  /**
   * 确定目标宿主列表。
   *
   * 优先级：显式 `--agent` > `--all` > 交互菜单。三者均无时不做选择，直接返回 null：
   * 自动装到所有已检测宿主会使用户失去选择权，也可能将 hook 写入并不使用的宿主。
   *
   * @returns 宿主 id 列表；未选择或用户取消时返回 null。
   */
  async resolveAgents(
    opts: ResolveAgentsOptions,
  ): Promise<string[] | null> {
    const explicit = opts.explicit?.trim();
    if (explicit) {
      // 取值原样传给安装器；未知取值由安装器报错，当前层不丢弃。
      const ids = explicit
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      if (ids.length > 0) return ids;
    }
    if (opts.all === true) return PromptGateway.of().installableIds();
    if (opts.interactive) return PromptGateway.of().pickAgents({action: opts.action, root: opts.root});

    const names = AGENT_GROUPS.flatMap((group) => [...group.ids]);
    process.stderr.write(
      Lang.of().t(
        `No host selected: specify one with --agent (${names.join(" / ")}), or use --all to install to every detected host.\n`,
        `未指定宿主：用 --agent 指定（${names.join(" / ")}），或用 --all 安装到全部已检测的宿主。\n`,
      ),
    );
    return null;
  }

  // 将宿主 id 归一成注册表键，供输出与去重使用。
  canonicalIds(ids: readonly string[]): HostId[] {
    const out: HostId[] = [];
    for (const id of ids) {
      const key = AgentRegistry.of().normalize(id);
      if (key && !out.includes(key)) out.push(key);
    }
    return out;
  }
}


export const AGENT_GROUPS: readonly AgentGroup[] = PromptGateway.of().buildAgentGroups();
