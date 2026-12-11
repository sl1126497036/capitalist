// CodeBuddy impl。

import {existsSync} from "node:fs";
import {join} from "node:path";
import {Lang} from "../../../../kernel/Lang";
import type {HostImpl, WorkerSession} from "../../ContractGateway";
import {ClaudeStyleHook} from "../shared/ClaudeStyleHook";
import {TRUST_PRESET, DirTrustGateway} from "../shared/DirTrustGateway";
import {SettingsHookPlanGateway} from "../shared/SettingsHookPlanGateway";
import {WorkerCommonGateway} from "../shared/WorkerCommonGateway";
import {TENCENT_MODEL_POLICY} from "../shared/TencentModelPolicy";
import {TENCENT_SESSION_ENV_DROP_NAMES} from "../shared/TencentEnv";
import {CodebuddyArgvRules} from "./CodebuddyArgvRules";

const LABEL = "CodeBuddy";

/**
 * CodeBuddy 的宿主实现。
 *
 * 写入位置与不写的配置见文件头。取用方按 `HostImpl` 字段读，缺失的 facet 表示该宿主
 * 不提供对应能力。
 */
const impl: HostImpl = {
  id: "codebuddy",
  label: LABEL,
  aliases: ["code-buddy", "tencent"],
  configDir: ".codebuddy",
  // 与 WorkBuddy 同族：共用客户端登录态与配置目录。
  family: "tencent",
  // 同族宿主共用以下环境变量；桌面端取值包含产品形态，由另一条 contains 特征区分。
  hostEnv: [{name: "CODEBUDDY_HOST"}],
  settingsFile: "settings.json",
  projectLocal: true,
  /*
   * hook 写用户级。WorkBuddy 在项目目录里看到 `.codebuddy` 就转受限模式，bash 不可用，
   * 插件即使装上也无法生效；将这份配置保留在家目录，项目里只保留 `.workbuddy`。
   */
  userLevelHook: true,
  knownModels: ["fast-model", "deepseek-v4.1-flash", "glm-5.3-flash"],
  cliBins: ["codebuddy", "codebuddy.cmd"],
  // 平台模型策略：未指定模型时用默认模型；禁用名单为空（见 shared/TencentModelPolicy.ts）。
  modelPolicy: TENCENT_MODEL_POLICY,

  hook: new ClaudeStyleHook({guessPriority: 30}),

  install: SettingsHookPlanGateway.of().settingsHookInstall("codebuddy", {
    // 后置提示只对 Windows 成立（Git Bash 执行 hook 的前置条件），其他平台不适用。
    notice: () =>
      process.platform === "win32"
        ? Lang.of().t(
          "CodeBuddy runs hooks through Git Bash on Windows (cmd and PowerShell are not supported)."
          + " Hook commands are written as POSIX paths; if hooks do not fire, check that Git Bash is available.",
          "CodeBuddy 在 Windows 上通过 Git Bash 执行 hook（cmd 与 PowerShell 不支持）。"
          + "hook 命令已按 POSIX 路径生成；若未生效，请先确认 Git Bash 可用。",
        )
        : null,
    // hook 命令是 node 绝对路径的直调，cmd 与 PowerShell 均能执行。宿主若以 Git Bash
    // 为 hook 执行器，本机缺 bash 时条目仍在但不会触发，这种情形只有装完才能发现。
    preconditions: (ctx) =>
      ctx.platform === "win32" && !WorkerCommonGateway.of().gitBashAvailable(ctx.platform)
        ? [Lang.of().t(
          "bash.exe not found: if this host runs hooks through Git Bash, the entries are written but never fire."
          + " Use another host, or install Git for Windows.",
          "本机缺少 bash.exe：宿主若经 Git Bash 执行 hook，条目会写入但不会触发；"
          + "请改用其他宿主，或安装 Git for Windows。",
        )]
        : [],
  }),

  worker: {
    key: "codebuddy",
    detectPriority: 30,
    // 只剔除宿主 HTTP 服务的端口变量；整个前缀剔除会连 CLI 的启动配置一起移除。
    //
    // 另剔 `ACC_PRODUCT_CONFIG*` 与 `CODEBUDDY_HOST`：宿主将产品配置注入成“桌面端身份”，
    // CLI 按注入的身份认证，与自身登录态不一致，非交互调用返回 `Authentication required`。
    // 剔除后 CLI 按自身 product.json 声明的身份认证，非交互调用恢复。失败源于宿主注入的
    // 身份覆盖了 CLI 身份，与用户登录状态无关。
    // CLI 以 `CODEBUDDY_AUTH_TOKEN` 作为 Bearer 令牌：设置后不再读客户端保存的凭证文件。
    authEnvVar: "CODEBUDDY_AUTH_TOKEN",
    envDropPrefixes: ["SERVER__", "ACC_PRODUCT_CONFIG"],
    envDropNames: ["CODEBUDDY_HOST", ...TENCENT_SESSION_ENV_DROP_NAMES],
    binNames: (platform) => WorkerCommonGateway.of().winBinNames(platform, "codebuddy"),
    // prompt 走 argv，不走 stdin：`-p` 的 stdin 要承载首次进入目录的信任确认，两者共用
    // 一条管道时 prompt 会被当作确认读入，进程随后读到 EOF 后空转等待。
    // `--port 0` 让 CLI 自选端口。默认端口固定（51073），与桌面端宿主同机运行时会触发
    // EADDRINUSE，而 CLI 在这种失败下仍以退出码 0 结束。
    argv: ({prompt, model, session, effort}) => [
      "-p",
      prompt,
      "--permission-mode",
      "bypassPermissions",
      "--port",
      "0",
      ...(model ? ["--model", model] : []),
      ...CodebuddyArgvRules.of().effortFlags(effort),
      ...CodebuddyArgvRules.of().streamArgs(),
      ...CodebuddyArgvRules.of().sessionArgs(session),
      ...CodebuddyArgvRules.of().debugArgs(),
    ],
    // 管道写法可用，但 stdin 要留给信任确认，因此不设 preferStdin。
    argvStdin: ({model, session, effort}) => [
      "-p",
      "--permission-mode",
      "bypassPermissions",
      "--port",
      "0",
      ...(model ? ["--model", model] : []),
      ...CodebuddyArgvRules.of().effortFlags(effort),
      ...CodebuddyArgvRules.of().streamArgs(),
      ...CodebuddyArgvRules.of().sessionArgs(session),
      ...CodebuddyArgvRules.of().debugArgs(),
    ],
    effortArgs: (level) => CodebuddyArgvRules.of().effortFlags(level),
    needsShell: WorkerCommonGateway.of().winShellForShim,
    // npm 全局安装将 .cmd 与包目录放在同一个前缀下。直连真实入口可以避开 shim 里的
    // `2>NUL` 跳转：受限环境里重定向被拒时整行短路，CLI 无法启动。
    program: ({bin, dir, platform}) => {
      if (platform !== "win32" || !/\.cmd$/i.test(bin)) return null;
      const entry = join(dir, "node_modules", "@tencent-ai", "codebuddy-code", "bin", "codebuddy");
      if (!existsSync(entry)) return null;
      return {bin: process.execPath, args: [entry]};
    },
  },

  workspace: DirTrustGateway.of().createWorkspaceFacet({
    configDir: ".codebuddy",
    // 项目里出现 `.codebuddy` 会让 WorkBuddy 转受限模式，而工作进程以 `bypassPermissions` 启动，不需要项目级权限模式。
    projectConfigDir: null,
    label: LABEL,
    ...TRUST_PRESET,
  }),
};

export {impl};

export default impl;
