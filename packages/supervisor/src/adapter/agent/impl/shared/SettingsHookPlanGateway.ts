/** 同协议宿主的 hook 条目生成：在 `<家目录>/<配置目录>/<配置文件>` 的 `hooks` 键下按原生事件名加条目，合并由安装器做。
 *  命令串三条硬要求：Windows 一律正斜杠（Git Bash 不识别反斜杠）、用当前 node 绝对路径（多版本环境的 PATH 常不含 node）、
 *  末尾 `--from <marker>` 供卸载识别自己写的条目。 */

import type {InstallContext, InstallEntry, InstallFacet} from "../../ContractGateway";


// 工具类事件的 matcher；提交输入与结束事件不识别 matcher。
const TOOL_MATCHER = "Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|Read|Glob|Grep";


// 挂载到 `hooks` 键的四个生命周期点，四个宿主的配置结构一致。
export const SETTINGS_HOOK_EVENTS = ["PreToolUse", "UserPromptSubmit", "Stop", "PreCompact"] as const;

export class SettingsHookPlanGateway {
  private static instance: SettingsHookPlanGateway | null = null;

  static of(): SettingsHookPlanGateway {
    return (SettingsHookPlanGateway.instance ??= new SettingsHookPlanGateway());
  }

  // 生成一条命令。`id` 是注册表键，写入 `--agent`，必须与 impl 的 id 一致。
  private commandFor(id: string, event: string, ctx: InstallContext): string {
    /*
     * 非 Windows 使用 PATH 中的 bin（package.json 的 bin 已声明 `capitalist-hook`）：
     * 命令不再绑定 node 与包内路径，更换 node 版本、升级或移动安装位置均不受影响。
     * 旧写法用 node 绝对路径直接调用，包更换目录后指向不存在的文件，升级时也无法被识别为过期。
     *
     * Windows 保留绝对路径：宿主可能经 Git Bash 执行，npm 的 .cmd shim 在部分宿主里不可用。
     */
    if (ctx.platform !== "win32") {
      return `capitalist-hook ${event} --agent ${id} --from ${ctx.marker}`;
    }
    const entry = ctx.entry.replace(/\\/g, "/");
    const node = ctx.node.replace(/\\/g, "/");
    return `"${node}" "${entry}" ${event} --agent ${id} --from ${ctx.marker}`;
  }

  private entryFor(id: string, event: string, ctx: InstallContext, withMatcher: boolean): InstallEntry {
    return {
      ...(withMatcher ? {matcher: TOOL_MATCHER} : {}),
      hooks: [
        {
          type: "command",
          command: this.commandFor(id, event, ctx),
          timeout: 5,
          statusMessage: `supervisor: ${ctx.marker}`,
        },
      ],
    };
  }

  /**
   * 按给定事件名生成 hooks 表。
   *
   * 只在 `PreToolUse` 上挂 matcher，其余事件的 matcher 由宿主忽略。
   */
  private planFor(
    id: string,
    events: readonly string[],
    ctx: InstallContext,
  ): Record<string, InstallEntry[]> {
    const plan: Record<string, InstallEntry[]> = {};
    for (const event of events) {
      plan[event] = [this.entryFor(id, event, ctx, event === "PreToolUse")];
    }
    return plan;
  }

  /**
   * 同协议宿主的 install facet。
   *
   * 挂载动作逐字相同：同一组生命周期点、同一条命令串、同一个幂等标记。差异只有 id 与
   * “装完还要用户做哪一步”，后者由 `extra` 给出。
   */
  settingsHookInstall(
    id: string,
    extra: Omit<InstallFacet, "plan"> = {},
  ): InstallFacet {
    return {
      plan: (ctx) => this.planFor(id, SETTINGS_HOOK_EVENTS, ctx),
      ...extra,
    };
  }
}
