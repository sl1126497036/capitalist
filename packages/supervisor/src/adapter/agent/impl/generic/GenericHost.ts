/** 通用 POSIX impl：stdin 收 JSON、退出码 2 阻断且 stderr 回填模型，能拦不能注入。
 *  只在显式 `--agent generic` 时将 `~/.capitalist/hooks.json` 挂四个点；不写信任列表与项目配置。
 *  清单里唯一的回退项，不参与自动探测。 */

import type {HookDecision, HostImpl, LifecyclePoint} from "../../ContractGateway";
import {ClaudeStyleHook} from "../shared/ClaudeStyleHook";
import {PosixExitGateway} from "../shared/PosixExitGateway";
import {SettingsHookPlanGateway} from "../shared/SettingsHookPlanGateway";

/**
 * 无结构化输出的 hook facet。
 *
 * 拒绝与注入均退化为 stderr 写入。
 */
class GenericHook extends ClaudeStyleHook {
  override readonly injects = false;
  override readonly structuredDeny = false;

  override deny(reason: string, _point: LifecyclePoint, _sessionId: string): HookDecision {
    return PosixExitGateway.of().posixDeny(reason);
  }

  // 无注入通道：将上下文写到 stderr 而不是 stdout，避免污染宿主的协议解析。
  override inject(context: string, _point: LifecyclePoint, _sessionId: string): HookDecision {
    return PosixExitGateway.of().posixInject(context);
  }
}

/**
 * 通用 POSIX 约定的宿主实现。
 *
 * 写入位置与不写的配置见文件头。这是清单里唯一的回退项，只在显式 `--agent generic`
 * 时被选中，不参与自动探测。
 */
const impl: HostImpl = {
  id: "generic",
  label: "Generic (POSIX)",
  aliases: ["posix", "plain"],
  configDir: ".capitalist",
  settingsFile: "hooks.json",
  fallback: true,

  hook: new GenericHook({guessPriority: -1}),

  // 显式 `--agent generic` 时可安装，供自建壳体接入。
  install: SettingsHookPlanGateway.of().settingsHookInstall("generic"),
};

export {impl};

export default impl;
