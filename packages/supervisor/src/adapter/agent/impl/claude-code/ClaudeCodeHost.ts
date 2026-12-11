/** Claude Code impl（其余同类宿主按同一协议对齐）：写 `~/.claude/settings.json` 的 `hooks` 四个点。
 *  `workspace` facet 默认、无 credential facet，工作进程沿用宿主自己的登录态；入口是 `claude -p`。
 *  宿主取值写入配置与 `.capitalist/workers/*.json`，只增不改。 */

import type {HostImpl} from "../../ContractGateway";
import {ClaudeStyleHook} from "../shared/ClaudeStyleHook";
import {SettingsHookPlanGateway} from "../shared/SettingsHookPlanGateway";
import {WorkerCommonGateway} from "../shared/WorkerCommonGateway";

/**
 * Claude Code 的宿主实现。
 *
 * 写入位置与不写的配置见文件头。取用方按 `HostImpl` 字段读，缺失的 facet 表示该宿主
 * 不提供对应能力。
 */
const impl: HostImpl = {
  id: "claude-code",
  label: "Claude Code",
  aliases: ["claude", "claudecode", "anthropic"],
  configDir: ".claude",
  settingsFile: "settings.json",
  projectLocal: true,
  // 当前宿主与腾讯系宿主不共用登录态，工作进程不可互相替代。
  family: "anthropic",
  hostEnv: [{name: "CLAUDE_PROJECT_DIR"}, {name: "CLAUDE_SESSION_ID"}],
  cliBins: ["claude", "claude.cmd"],

  hook: new ClaudeStyleHook({guessPriority: 40}),

  install: SettingsHookPlanGateway.of().settingsHookInstall("claude-code"),

  worker: {
    // 宿主对外名称与 impl id 一致，均为 claude-code。
    key: "claude-code",
    envDropPrefixes: ["CLAUDE"],
    detectPriority: 20,
    binNames: (platform) => WorkerCommonGateway.of().winBinNames(platform, "claude"),
    argv: ({prompt, model}) => [
      "-p",
      prompt,
      "--permission-mode",
      "acceptEdits",
      "--output-format",
      "text",
      ...(model ? ["--model", model] : []),
    ],
    argvStdin: ({model}) => ["-p", "--output-format", "text", ...(model ? ["--model", model] : [])],
    // `-p` 不与目录信任确认共用 stdin，管道写法可用。
    preferStdin: true,
    needsShell: WorkerCommonGateway.of().winShellForShim,
  },
};

export {impl};

export default impl;
