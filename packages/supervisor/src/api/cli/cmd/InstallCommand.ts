/**
 * 宿主安装命令：将 hook 与技能写入所选宿主的配置，或从宿主中移除。
 * 交互选择在 `--yes` / `--dry-run` / 非 TTY 三种输入下均必须有确定结果。
 */

import {join} from "node:path";
import {AgentRegistry} from "../../../adapter/agent/AgentRegistry";
import {Lang} from "../../../kernel/Lang";
import {CommandArgs, type Parsed} from "../CommandArgs";

export class InstallCommand {
  private static instance: InstallCommand | null = null;

  static of(): InstallCommand {
    return (InstallCommand.instance ??= new InstallCommand());
  }

  agentList(p: Parsed): string | undefined {
    const first = CommandArgs.of().flagString(p, "agent");
    const rest = p.positional.filter((x) => !x.startsWith("-"));
    const all = [first, ...rest].filter((x): x is string => Boolean(x && x.trim()));
    if (all.length === 0) return undefined;
    return all.join(",");
  }

  // 安装 hook 与技能：未选择宿主时不写任何配置，退出码非零由调用方给出。
  async cmdInstall(p: Parsed): Promise<number> {
    const {InstallRunner} = await import("../../../adapter/install/InstallRunner");
    const {PromptGateway} = await import("../../../adapter/install/PromptGateway");
    // 先定语言：菜单与安装结果用同一套语言；未给 `--lang` 时依次取 `CAPITALIST_LANG`、系统语言。
    Lang.of().select(CommandArgs.of().flagString(p, "lang"));
    const root = CommandArgs.of().flagString(p, "root") ?? process.cwd();
    const dryRun = CommandArgs.of().flagBool(p, "dry-run");
    const interactive = !dryRun && !CommandArgs.of().flagBool(p, "yes") && process.stdin.isTTY === true;
    const chosen = await PromptGateway.of().resolveAgents({
      action: "install",
      explicit: InstallCommand.of().agentList(p),
      all: CommandArgs.of().flagBool(p, "all"),
      // dry-run 只报计划、不改配置
      interactive,
      root,
    });
    // 未选择宿主时不做任何写入：退出码非零，脚本与自动化按退出码判定“未安装”。
    if (chosen === null) return 1;
    return await InstallRunner.of().runInstall({
      hosts: chosen,
      dryRun,
      verbose: CommandArgs.of().flagBool(p, "verbose"),
      root,
    });
  }

  // 卸载 hook 与技能：未选择宿主时不执行任何操作，以成功状态退出。
  async cmdUninstall(p: Parsed): Promise<number> {
    const {InstallRunner} = await import("../../../adapter/install/InstallRunner");
    const {PromptGateway} = await import("../../../adapter/install/PromptGateway");
    Lang.of().select(CommandArgs.of().flagString(p, "lang"));
    const root = CommandArgs.of().flagString(p, "root") ?? process.cwd();
    const chosen = await PromptGateway.of().resolveAgents({
      action: "uninstall",
      explicit: InstallCommand.of().agentList(p),
      all: CommandArgs.of().flagBool(p, "all"),
      interactive: !CommandArgs.of().flagBool(p, "yes") && process.stdin.isTTY === true,
      root,
    });
    if (chosen === null) return 0;
    return InstallRunner.of().runUninstall({
      hosts: chosen,
      keepSkill: CommandArgs.of().flagBool(p, "keep-skill"),
      verbose: CommandArgs.of().flagBool(p, "verbose"),
      root,
    });
  }
}
