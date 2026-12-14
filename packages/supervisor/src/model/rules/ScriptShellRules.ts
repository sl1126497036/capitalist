/** 命令行正文的删除判定：目标可解析时按归属判定，含变量或通配符时送审。
 *  shell 脚本、包脚本与实参里的命令共用同一套结论，避免同一条 `rm` 在不同入口判定结果不同。
 *  本模块仅读取传入的文本，不访问磁盘。 */

import {LocalGuardRules} from "./LocalGuardRules";
import {PathsModel} from "../record/PathsModel";


// 判定入参：任务根与免判目录。
export interface ShellJudgeOpts {
  root: string | null;
  allowPaths: readonly string[];
}

// 一条命令行的结论。`target` 只在拒绝或送审时给出。
export interface ShellVerdict {
  decision: "allow" | "deny" | "review";
  target: string;
  why: string;
}

export class ScriptShellRules {
  private static instance: ScriptShellRules | null = null;

  static of(): ScriptShellRules {
    return (ScriptShellRules.instance ??= new ScriptShellRules());
  }

  /**
   * 判定一段命令文本里的删除动作。目标全部落在任务根内或免判目录时放行；有一处落在根外即拒绝；
   * 目标无法解析（变量、通配符或目标缺失）时送审，不按拒绝处理。
   * @param text 命令行原文，可含多段与引号。
   * @param opts 任务根与免判目录。
   */
  judge(text: string, opts: ShellJudgeOpts): ShellVerdict {
    const parsed = LocalGuardRules.of().extractDeleteArgs(String(text ?? ""));
    if (parsed.unsafe) {
      return {decision: "review", target: "（变量或通配符）", why: "删除目标含变量或通配符，静态判定无法确定范围"};
    }
    if (parsed.targets.length === 0) {
      return {decision: "review", target: "（未给出目标）", why: "删除命令没有可核对的目标"};
    }
    const taskRoot = opts.root ? LocalGuardRules.of().normLocal(opts.root) : "";
    for (const target of parsed.targets) {
      if (!ScriptShellRules.of().allowed(target, taskRoot, opts.allowPaths)) {
        return {decision: "deny", target, why: "目标落在任务根之外"};
      }
    }
    return {decision: "allow", target: "", why: ""};
  }

  // 单个目标是否落在任务根内或免判目录里。无法归一为路径时按不允许处理。
  private allowed(target: string, taskRoot: string, allowPaths: readonly string[]): boolean {
    const np = LocalGuardRules.of().normLocal(target, taskRoot !== "" ? taskRoot : null);
    if (!np) return false;
    if (taskRoot !== "" && PathsModel.of().isInside(np, taskRoot)) return true;
    for (const dir of allowPaths) {
      const allowed = LocalGuardRules.of().normLocal(dir);
      if (allowed && PathsModel.of().isInside(np, allowed)) return true;
    }
    return false;
  }
}
