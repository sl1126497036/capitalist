/** WorkBuddy impl：hooks 写 `~/.workbuddy/settings.json`（四个点，事件名同参照协议），不写 `~/.workbuddy/hooks/`。
 *  workspace facet 写同族宿主目录——`~/.codebuddy/settings.json` 的 `trustedDirectories` 与 `<根>/.codebuddy/settings.json` 的 `permissions`。
 *  差异：hook 经 POSIX shell 执行（命令里用 `$HOME` 与正斜杠）；自动纳管读 `~/.workbuddy/capitalist-watch.json`；
 *  桌面端是 Electron 壳、没有可靠 `-p` 入口，不参与自动探测（要用 `--worker-cmd` 指真实入口）。 */

import {Lang} from "../../../../kernel/Lang";
import type {HostImpl} from "../../ContractGateway";
import {ClaudeStyleHook} from "../shared/ClaudeStyleHook";
import {TRUST_PRESET, DirTrustGateway} from "../shared/DirTrustGateway";
import {SettingsHookPlanGateway} from "../shared/SettingsHookPlanGateway";
import {WorkerCommonGateway} from "../shared/WorkerCommonGateway";
import {TENCENT_MODEL_POLICY} from "../shared/TencentModelPolicy";
import {TENCENT_SESSION_ENV_DROP_NAMES} from "../shared/TencentEnv";

const LABEL = "WorkBuddy";


/**
 * WorkBuddy 的宿主实现。
 *
 * 写入位置与不写的配置见文件头。取用方按 `HostImpl` 字段读，缺失的 facet 表示该宿主
 * 不提供对应能力。
 */
const impl: HostImpl = {
  id: "workbuddy",
  label: LABEL,
  aliases: ["wb", "work-buddy"],
  configDir: ".workbuddy",
  // 与 CodeBuddy 同族：共用客户端登录态与配置目录；桌面端不支持非交互执行时，由同族 CLI 承担工作进程。
  family: "tencent",
  // 同族共用 CodeBuddy 的注入变量，取值里带产品形态即说明是桌面端。
  hostEnv: [{name: "CODEBUDDY_HOST", contains: "workbuddy"}],
  settingsFile: "settings.json",
  projectLocal: true,
  knownModels: ["fast-model", "deepseek-v4.1-flash", "glm-5.3-flash"],
  cliBins: ["workbuddy", "workbuddy.cmd"],
  // 平台模型策略：未指定模型时用默认模型；禁用名单为空（见 shared/TencentModelPolicy.ts）。
  modelPolicy: TENCENT_MODEL_POLICY,

  hook: new ClaudeStyleHook({guessPriority: 50}),

  install: SettingsHookPlanGateway.of().settingsHookInstall("workbuddy", {
    // hook 命令本身不经 shell 语法；宿主若以 Git Bash 为执行器，缺 bash 时条目写入但不触发。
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
    key: "workbuddy",
    // 工作进程走 codebuddy -p，令牌变量与之一致。
    authEnvVar: "CODEBUDDY_AUTH_TOKEN",
    /*
     * `ACC_PRODUCT_CONFIG_PATH` 是宿主启动子进程时带下来的产品身份，子进程读到后即按桌面端
     * 身份认证。桌面端凭证与桌面进程绑定、不能转交，子进程只会收到 Authentication required。
     * 剔除后 CLI 回到自身身份，用 CodeBuddy 的独立凭证认证。重新登录不能解决认证失败。
     */
    envDropPrefixes: ["SERVER__", "ACC_PRODUCT_CONFIG"],
    envDropNames: ["WORKBUDDY_SESSION_ID", ...TENCENT_SESSION_ENV_DROP_NAMES],
    // 无 detectPriority：Electron 壳没有可靠的非交互入口，不能参与自动探测。
    binNames: (platform) => WorkerCommonGateway.of().winBinNames(platform, "workbuddy"),
    argv: ({prompt, model}) => ["-p", prompt, ...(model ? ["--model", model] : [])],
    argvStdin: ({model}) => ["-p", "--permission-mode", "bypassPermissions", ...(model ? ["--model", model] : [])],
    needsShell: WorkerCommonGateway.of().winShellForShim,
  },

  // 桌面端登录态由宿主注入、会话内无法补授权：通道失败时提示重启监工重走授权弹窗。
  chatAuthHint: () =>
    "\n启动监工时没有取得宿主登录态。重启监工并在弹窗中选择允许；启动日志会写明是未登录、被拒还是格式不支持。",

  // 用户级信任写入 `.codebuddy`，与本 impl 的 `configDir`（`.workbuddy`）不同：同族宿主读
  // 同一份 `trustedDirectories`，移动位置会让已准备过的目录重新变为未信任状态。
  // 项目级权限不写：WorkBuddy 在任务根见到 `.codebuddy` 就转受限模式，不执行终端命令。
  workspace: DirTrustGateway.of().createWorkspaceFacet({
    configDir: ".codebuddy",
    projectConfigDir: null,
    label: LABEL,
    ...TRUST_PRESET,
  }),
};

export {impl};

export default impl;
