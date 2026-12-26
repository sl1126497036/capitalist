#!/usr/bin/env node
/**
 * `capitalist` 命令行入口。
 *
 * 本文件只做三件事：识别通用开关、按命令表分发、将退出码交回 shell。各命令实现只承担各自职责，
 * 参数取值统一走 `CommandArgs`，输出统一走 `OutputUtils`，命令名与实现的对应在 `CommandTable`。
 *
 * hook 是另一个进程（`adapter/agent/HookEntry.ts`），与本文件共享 `model/`、`service/` 但不共享生命周期：hook 在工作
 * 进程内由事件触发调用，必须快速返回且不能抛异常；本文件是交互式命令，出错必须说明原因。
 */

import {PermissionRules} from "../../model/rules/PermissionRules";
import {CommandArgs} from "./CommandArgs";
import {COMMAND_HELP, HELP, VERSION} from "./HelpText";
import {Lang} from "../../kernel/Lang";
import {OutputUtils} from "../../kernel/util/OutputUtils";
import {COMMANDS} from "./CommandTable";
import {COMMAND_ALIASES} from "./CommandAliases";
import {RemovedCommand} from "./cmd/RemovedCommand";

export class CliMain {
  private static instance: CliMain | null = null;

  static of(): CliMain {
    return (CliMain.instance ??= new CliMain());
  }

  // 版本号与上次 check-update 的提示；只读缓存，不联网。
  private async printVersion(): Promise<number> {
    OutputUtils.write(`capitalist ${VERSION}\n`);
    // 脚本里调用 --version 不应因此等待，只读取上次的结论。
    const {UpdateCheckService} = await import("../../service/UpdateCheckService");
    const hint = UpdateCheckService.of().cachedUpdateNotice(VERSION);
    if (hint) OutputUtils.write(`${hint}\n`);
    return 0;
  }

  /**
   * 工作进程执行监工命令时的说明。
   * 名单与判定在 `PermissionRules`（守卫模块的写入口），本文件只决定提示文案与退出码。
   */
  private supervisorOnlyNotice(cmd: string): number {
    // 直接从白名单列举，避免提示文案另维护一份会与 WORKER_COMMANDS 漂移的命令清单。
    const allowed = PermissionRules.of().workerCommands().join(" / ");
    OutputUtils.write(
      Lang.of().t(`Supervisor-only command; workers cannot run it: ${cmd}\n` +
        `Workers may report, inspect and add guard reasons with: ${allowed}.\n` +
        `To change scheduling (cancel, pause, dispatch), file it with capitalist notify for the supervisor to judge.\n`,
        `该命令仅限监工执行，工作进程不可调用：${cmd}\n` +
        `工作进程可用命令（上报、查看与守卫补理由）：${allowed}。\n` +
        `如需改变调度（取消、暂停、派单），请使用 capitalist notify 说明诉求，由监工裁决。\n`),
    );
    return 3;
  }

  // 未知命令：输出提示与完整帮助，走 stderr，退出码 1。
  private unknownCommand(cmd: string): number {
    process.stderr.write(Lang.of().t(`Unknown command: ${cmd}\n\n${HELP}`, `未知命令：${cmd}\n\n${HELP}`));
    return 1;
  }

  // 缩写归一为完整命令名，未知名称原样返回；通过 `hasOwnProperty` 判断，避免 `constructor` 等原型键被误认为缩写。
  private canonicalCommand(cmd: string): string {
    return Object.prototype.hasOwnProperty.call(COMMAND_ALIASES, cmd) ? (COMMAND_ALIASES[cmd] ?? cmd) : cmd;
  }

  async main(): Promise<number> {
    // 版本、帮助与语言三个通用开关先归一：单横线写法没有 `--`，解析器会将其视为命令名或位置参数，
    // 进入“未知命令”分支，或被安装器识别为宿主名。
    const argv = process.argv.slice(2).map((a) => {
      if (a === "-h") return "--help";
      if (a === "-cn") return "--lang=cn";
      if (a === "-en") return "--lang=en";
      return a;
    });
    if (argv.includes("--version") || argv.includes("-v") || argv.includes("-V")) return CliMain.of().printVersion();

    const p = CommandArgs.of().parse(argv);
    // 缩写归一后，单命令帮助、工作进程权限判定与分发均按完整名处理。
    p.cmd = CliMain.of().canonicalCommand(p.cmd);
    // 显式语言开关对所有命令生效；未给定时保持各命令原有默认，安装器在自身入口另按系统语言判定。
    const lang = CommandArgs.of().flagString(p, "lang");
    if (lang !== undefined) Lang.of().select(lang);
    // 已移除的命令：旧脚本按原样调用时给出替代写法，不进入“未知命令 + 整屏帮助”分支。
    if (p.cmd === "fire") return RemovedCommand.of().cmdFireRemoved();
    if (!p.cmd) {
      OutputUtils.write(HELP);
      return 0;
    }

    // 单命令帮助：capitalist <cmd> --help 打印指定命令的规则（含生效时机），不执行实际逻辑。
    if (CommandArgs.of().flagBool(p, "help")) {
      OutputUtils.write(`${COMMAND_HELP[p.cmd] ?? HELP}\n`);
      return 0;
    }

    if (String(process.env.CAPITALIST_WORKER_ID ?? "").trim() && !PermissionRules.of().workerMayRun(p.cmd)) {
      return CliMain.of().supervisorOnlyNotice(p.cmd);
    }

    const run = COMMANDS[p.cmd];
    return run ? await run(p) : CliMain.of().unknownCommand(p.cmd);
  }
}
