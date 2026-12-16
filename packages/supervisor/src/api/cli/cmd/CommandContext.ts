/**
 * 命令共用的前置条件：任务根与状态、守卫。
 *
 * 开工前的两步集中处理，失败信息只有一套规则。
 */

import {PolicyModel, type Policy} from "../../../model/policy/PolicyModel";
import {PathsModel} from "../../../model/record/PathsModel";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import type {TaskState} from "../../../kernel/Types";
import {HostPaths} from "../../../adapter/agent/HostPaths";
import {CommandArgs, type Parsed} from "../CommandArgs";
import {OutputUtils} from "../../../kernel/util/OutputUtils";
import {Lang} from "../../../kernel/Lang";

// 记录类命令的上下文：任务根、状态、守卫三项。
export interface CmdCtx {
  root: string;
  state: TaskState;
  policy: Policy;
}

export class CommandContext {
  private static instance: CommandContext | null = null;

  static of(): CommandContext {
    return (CommandContext.instance ??= new CommandContext());
  }

  /**
   * 取任务根。
   *
   * 显式 `--root` 优先，否则从当前目录向上找。找不到直接报错退出。
   */
  rootOrDie(p: Parsed): string {
    const root = CommandArgs.of().flagString(p, "root") ?? PathsModel.of().findRoot();
    if (!root) OutputUtils.die("当前目录不在任务根内。初始化命令：capitalist start <目标> --policy <守卫名>");
    return root;
  }

  /**
   * 读状态与守卫。
   *
   * 守卫优先按记录里的绝对路径读；路径失效时按守卫名在 skill 目录中再查找一次，并将找到的
   * 新路径写回状态。
   */
  loadOrDie(root: string): { state: TaskState; policy: Policy } {
    const state = TaskStateModel.of().load(root);
    if (!state) OutputUtils.die(`${root} 下没有可用的 .capitalist/runtime/state.json`);

    let policy = PolicyModel.of().loadPolicy(state.policy_path) ?? PolicyModel.of().loadPolicy(state.policy, HostPaths.of().skillDirs());
    if (!policy) OutputUtils.die(`守卫文件丢失：${state.policy_path}`);

    if (policy.file !== state.policy_path) {
      state.policy_path = policy.file;
      TaskStateModel.of().save(root, state);
    }
    return {state, policy};
  }

  // 记录类命令要的上下文：任务根、状态、守卫，与 rootOrDie + loadOrDie 同一套规则。
  ctxOrDie(p: Parsed): CmdCtx {
    const root = this.rootOrDie(p);
    const {state, policy} = this.loadOrDie(root);
    return {root, state, policy};
  }

  // 会话 id 从 shell 环境读入，未设置时为空串。
  sessionId(): string {
    return process.env.CAPITALIST_SESSION_ID ?? "";
  }

  // 状态文件写冲突的统一文案：多个写入口重试后仍失败时给出同一提示。
  stateConflictText(): string {
    return Lang.of().t(
      "State write conflict; the retry failed too. Run the command again",
      "状态写入冲突，重试后仍未成功：请再执行一次",
    );
  }
}
