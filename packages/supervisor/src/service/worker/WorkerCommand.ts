/** 工作进程的命令行与环境构造：宿主探测、可执行文件定位、参数拼接、环境裁剪。
 *  本模块只负责命令行与环境的构造，进程控制见 {@link WorkerHandle}。 */

import {HostDetectGateway} from "../../adapter/agent/HostDetectGateway";
import {delimiter, dirname, join, win32} from "node:path";
import {Dispatch} from "../../model/record/DispatchReadsModel";
import {WorkersModel, WORKER_STATUS} from "../../model/record/WorkersModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {workers as workersLoc} from "../../model/record/PathLayoutModel";
import {WorkerFilesModel} from "../../model/record/WorkerFilesModel";
import {ChatDiagFileModel} from "../../model/record/ChatDiagFileModel";
import type {HostImpl, WorkerSession} from "../../adapter/agent/ContractGateway";
import {AgentRegistry} from "../../adapter/agent/AgentRegistry";
import {SessionLaneService} from "../judge/SessionLaneService";
import type {WorkerHost} from "./WorkerHandle";

/**
 * 解析 Windows 下腾讯系 CLI（CodeBuddy / WorkBuddy headless，后者工作进程同样走 codebuddy）应显式使用的 PowerShell。
 *
 * 这些 CLI 启动时先探测 PowerShell 7（pwsh）：本机未安装时探测抛 ENOENT，CLI 捕获后回退系统自带的
 * Windows PowerShell 5.1，命令仍可正常执行，只留下调试噪音。这里在子进程环境中指定一个确实存在的解释器，
 * 让探测第一步即命中，兼容未安装 PowerShell 7 的插件用户，不要求额外安装 64 位运行时。
 *
 * 返回 null 表示不注入：非 Windows；已显式设置 `CODEBUDDY_POWERSHELL_PATH`（即使路径无效也不覆盖用户选择，
 * 交由 CLI 自行告警回退）；或标准位置均不存在（保留 CLI 原生的 PATH 探测与硬编码回退）。
 * 候选路径固定按 Windows 规则拼接，保证该纯函数在非 Windows 的测试机上也得到一致结果。
 */
export function resolveWindowsPowerShellPath(input: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists: (path: string) => boolean;
}): string | null {
  if (input.platform !== "win32") return null;
  if (input.env.CODEBUDDY_POWERSHELL_PATH) return null;

  const candidates: string[] = [];
  const programFiles = input.env.ProgramFiles;
  if (programFiles) candidates.push(win32.join(programFiles, "PowerShell", "7", "pwsh.exe"));
  const programFilesX86 = input.env["ProgramFiles(x86)"];
  if (programFilesX86 && programFilesX86 !== programFiles) {
    candidates.push(win32.join(programFilesX86, "PowerShell", "7", "pwsh.exe"));
  }
  const systemRoot = input.env.SystemRoot || "C:\\Windows";
  candidates.push(win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));

  for (const candidate of candidates) {
    try {
      if (input.exists(candidate)) return candidate;
    } catch {
      // 单个候选不可访问时继续尝试下一个；环境探测不得阻断子进程启动。
    }
  }
  return null;
}

// PowerShell 回退诊断每个监工进程只写一次：worker 与判定通道会反复构造环境，避免重复刷同一条记录。
let powerShellFallbackNoted = false;

export class WorkerCommand {
  private static instance: WorkerCommand | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): WorkerCommand {
    return (WorkerCommand.instance ??= new WorkerCommand());
  }


  /**
   * 按“当前宿主的族”探测可用的工作进程宿主。监工运行在宿主进程内，工作进程必须与宿主同族：同族共用客户端登录态，跨族会使用
   * 另一个产品线的账号。无法判定当前宿主时（纯命令行环境）才回退到按 `detectPriority` 选取——此时无宿主登录态可用，仅依据 CLI
   * 是否存在判定。桌面端外壳类宿主不声明 `detectPriority`、无可靠的非交互入口，探测会得到无响应的进程，改由同族 CLI 承担。
   */
  detectWorkerHost(): WorkerHost | null {
    const current = HostDetectGateway.of().currentHost();
    if (!current) {
      for (const impl of AgentRegistry.of().workerHosts()) {
        if (impl.worker?.detectPriority === undefined) continue;
        if (this.findBin(impl.worker.key)) return impl.worker.key;
      }
      return null;
    }

    const self = AgentRegistry.of().byId(current);
    const candidates = [
      // 当前宿主具备非交互入口时优先，避免由同族实现承担工作进程时改变行为。
      ...(self?.worker?.detectPriority !== undefined ? [self] : []),
      ...AgentRegistry.of().siblings(current),
    ];
    for (const impl of candidates) {
      if (impl.worker?.detectPriority === undefined) continue;
      if (this.findBin(impl.worker.key)) return impl.worker.key;
    }
    return null;
  }

  // 取工作进程宿主取值对应的 impl；`custom` 与未知取值均返回 null。
  workerImpl(host: WorkerHost): HostImpl | null {
    return AgentRegistry.of().workerByKey(host);
  }

  // 在 PATH 上查找宿主可执行文件；`CAPITALIST_WORKER_BIN` 优先，找不到返回 null。
  findBin(host: WorkerHost): string | null {
    const override = process.env.CAPITALIST_WORKER_BIN;
    if (override) return override;

    const impl = this.workerImpl(host);
    const names = impl ? impl.worker?.binNames(process.platform) ?? [] : [host];
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      if (!dir) continue;
      for (const name of names) {
        const p = join(dir, name);
        if (WorkerFilesModel.of().exists(p)) return p;
      }
    }
    return null;
  }

  /**
   * 宿主注入、不传给工作进程的变量前缀，由各 impl 的 `worker.envDropPrefixes` 汇总，`CAPITALIST_` 为框架自身前缀。
   * 前缀剔除只适用于整个命名空间均属于宿主会话的变量。
   */
  envDropPrefixes(): string[] {
    const own = new Set(["CAPITALIST_"]);
    for (const impl of AgentRegistry.of().workerHosts()) {
      for (const p of impl.worker?.envDropPrefixes ?? []) own.add(p.toUpperCase());
    }
    return [...own];
  }

  // 按完整名剔除的变量，由各 impl 的 `worker.envDropNames` 汇总。
  private envDropNames(): Set<string> {
    const own = new Set<string>();
    // 宿主注入的本地代理会使宿主 CLI 在 setProxy 阶段崩溃，须按完整名剔除。
    for (const n of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) own.add(n);
    for (const impl of AgentRegistry.of().workerHosts()) {
      for (const n of impl.worker?.envDropNames ?? []) own.add(n.toUpperCase());
    }
    return own;
  }

  // 变量名是否命中宿主会话的剔除规则。
  private isDropped(name: string): boolean {
    const up = name.toUpperCase();
    if (this.envDropNames().has(up)) return true;
    return this.envDropPrefixes().some((p) => up.startsWith(p));
  }

  /**
   * 工作进程继承监工会话的整份环境，再剔除宿主会话标记；剔除规则由 impl 按语义声明。
   * 只透传一组固定的系统变量会丢弃 CLI 自身的配置项，使进程无会话输出。
   */
  workerEnv(extra?: Record<string, string | undefined>): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v !== "string" || v === "") continue;
      if (this.isDropped(k)) continue;
      // 宿主令牌仅以宿主声明的认证变量名出现在子进程中，内部传递变量不透传给下游进程。
      if (k === "CAPITALIST_HOST_TOKEN") continue;
      env[k] = v;
    }

    // 将宿主 node 的 bin 目录前置到 PATH：工作进程通过 `capitalist report / ask / block` 回写结果，capitalist 与 node 同目录。
    const nodeDir = dirname(process.execPath);
    if (nodeDir) {
      env.PATH = env.PATH ? `${nodeDir}${delimiter}${env.PATH}` : nodeDir;
    }

    for (const [k, v] of Object.entries(extra ?? {})) {
      if (typeof v === "string" && v !== "") env[k] = v;
    }
    this.applyWindowsPowerShellEnv(env);
    return env;
  }

  /**
   * Windows 下为腾讯系 CLI 补齐可用的 PowerShell 路径：优先 PowerShell 7，缺失时回退系统自带 5.1。
   * 只补空缺，不覆盖 process.env、extra 或调用方显式给出的 `CODEBUDDY_POWERSHELL_PATH`；
   * 探测与诊断写盘的任何异常都静默降级为不注入，绝不向调度层抛出。
   */
  private applyWindowsPowerShellEnv(env: Record<string, string>): void {
    let selected: string | null = null;
    try {
      selected = resolveWindowsPowerShellPath({
        platform: process.platform,
        env,
        exists: (p) => WorkerFilesModel.of().exists(p),
      });
    } catch {
      return;
    }
    if (!selected || env.CODEBUDDY_POWERSHELL_PATH) return;
    env.CODEBUDDY_POWERSHELL_PATH = selected;

    // 回退到 5.1（即未安装 PS7 的目标用户环境）时留一条诊断：ENOENT 探测本身无害，但解释器版本差异需可追溯。
    if (!powerShellFallbackNoted && /WindowsPowerShell/i.test(selected)) {
      powerShellFallbackNoted = true;
      try {
        ChatDiagFileModel.of().writeChatDiagFile({
          at: new Date().toISOString(),
          kind: "windows_powershell_fallback",
          selected,
          note: "未发现 PowerShell 7，已为工作进程与判定通道指定系统自带的 Windows PowerShell 5.1；CLI 对 pwsh 的 ENOENT 仅为探测噪音，不影响执行。",
        });
      } catch {
        // 诊断写盘失败不影响子进程环境。
      }
    }
  }

  // 已剔除的宿主变量名，写入工作进程日志供追溯（不含值）。
  droppedHostEnv(): string[] {
    return Object.keys(process.env).filter((k) => this.isDropped(k)).sort();
  }

  // 组装启动参数（prompt 经 argv 传入）；宿主差异集中在 impl 的 `WorkerFacet`。
  buildArgs(
    host: WorkerHost,
    prompt: string,
    model?: string,
    session?: WorkerSession,
    effort?: string,
  ): string[] {
    const facet = this.workerImpl(host)?.worker;
    if (!facet) return [prompt]; // custom：参数只有 prompt，入口由调用方给出
    return facet.argv({
      prompt,
      ...(model ? {model} : {}),
      ...(session ? {session} : {}),
      ...(effort ? {effort} : {}),
    });
  }

  /**
   * 同 `buildArgs`，但 prompt 由 stdin 送入；仅在 impl 显式声明 `preferStdin` 时启用。
   * 返回 null 表示宿主不使用管道或管道语义未确认，由调用方回退到 argv。
   */
  buildArgsStdin(
    host: WorkerHost,
    model?: string,
    session?: WorkerSession,
    effort?: string,
  ): string[] | null {
    const facet = this.workerImpl(host)?.worker;
    if (!facet?.argvStdin || !facet.preferStdin) return null;
    return facet.argvStdin({...(model ? {model} : {}), ...(session ? {session} : {}), ...(effort ? {effort} : {})});
  }

  // 可执行文件是否必须经 shell 才能 spawn（Windows 批处理 shim 等）。
  needsShell(bin: string, host?: WorkerHost): boolean {
    const facet = host ? this.workerImpl(host)?.worker : undefined;
    return facet?.needsShell?.(bin, process.platform) ?? (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin));
  }

  /**
   * 将 `--worker-cmd` 模板拆成 argv：先按空白拆分再替换 `{prompt}`，否则含空格与换行的 prompt 会被拆成多个参数。
   * 不经 shell，避免将 prompt 内容当作命令执行。
   */
  parseWorkerCmd(tpl: string, prompt: string): { bin: string; args: string[] } {
    const unquote = (s: string): string => s.replace(/^["']/, "").replace(/["']$/, "");
    const parts = tpl.trim().split(/\s+/).map(unquote);
    const bin = parts[0] ?? "";
    return {bin, args: parts.slice(1).map((p) => p.replace("{prompt}", prompt))};
  }

  /**
   * 派单说明只写本派单的边界，不写领域手法；`adopt` / `supervise` 会改流程状态，禁止出现在派单说明里。
   * 派单标题随 `dispatch` 原样带入 prompt，工作进程不解析。
   */
  /**
   * 判定本派单是否续接上一次会话；会话 id 按分片或派生链派生并固定，监工或机器重启均不影响续接。
   * 宿主用 `--resume <id>` 续接会话。
   */
  resolveSession(root: string, dispatch: Dispatch): WorkerSession {
    // 会话身份与占用判定交给 `sessionLane`，本模块只判定当前会话是否被占用：同一会话同时只允许一个进程续用，否则两个进程会同时写入同一份上下文，导致内容错乱。
    return SessionLaneService.of().pickLane(root, dispatch, (sessionId) =>
      WorkersModel.of().listWorkers(root).some(
        (w) =>
          (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting) &&
          SessionLaneService.of().laneOfWorker(w) === sessionId &&
          /*
           * `w.pid` 为 0 表示当时未取到 pid。若直接调用 `process.kill(0, 0)`，POSIX 下会
           * 探测整个进程组且恒返回成功，把未取到 pid 视为仍在运行，长期占用会话；
           * 当前按不存在处理，会话可以正常复用。
           */
          (w.mode === "visible" || ProcessStore.of().pidAlive(w.pid)),
      ),
    );
  }

  // 将参数整理成 shell 可安全传递的形式。cmd.exe 以引号加倍转义，不用反斜杠；含换行的参数在命令行层面无法表达，调用方须优先判断能否改用 stdin。
  /**
   * 将本派单说明写成独立文件 `.capitalist/workers/<workerId>/brief.md`，每个工作进程各一份、互不覆盖；工作进程复查要求时只读取本工作进程的文件，不查共用记录。
   */
  writeWorkerBrief(root: string, workerId: string, text: string): void {
    try {
      const p = workersLoc.brief(root, workerId);
      WorkerFilesModel.of().write(p, text);
    } catch {
      // 写入失败不影响启动：正文已经内联在提示词里
    }
  }
}
