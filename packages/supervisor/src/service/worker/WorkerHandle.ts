/** 一次启动的进程句柄：子进程、相位、退出码与监听退订收在同一个对象里。
 *  记录仍由调度层写；按 pid 的跨进程终止无法取得句柄，继续走 `WorkerTerminateService` 的 `killTree`。 */

import {type ChildProcess, spawn} from "node:child_process";
import {ShellUtils} from "../../kernel/util/ShellUtils";
import {dirname, join} from "node:path";
import {WorkerFilesModel} from "../../model/record/WorkerFilesModel";
import {Dispatch} from "../../model/record/DispatchReadsModel";
import {WorkerRecord, WorkersModel, WORKER_STATUS} from "../../model/record/WorkersModel";
import {IdMapModel} from "../../model/record/IdMapModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {AgentRegistry} from "../../adapter/agent/AgentRegistry";
import type {WorkerSession} from "../../adapter/agent/ContractGateway";
import {WorkerRegistryService} from "./WorkerRegistryService";
import {TextUtils} from "../../kernel/util/TextUtils";
import {FirstPromptService} from "./prompts/FirstPromptService";
import {ResumePromptService} from "./prompts/ResumePromptService";
import {WorkerTerminateService} from "./WorkerTerminateService";
import {WorkerCommand} from "./WorkerCommand";
import {WorkerStartProbe} from "./WorkerStartProbe";

/**
 * 工作进程宿主的取值集合，由各 impl 的 `WorkerFacet.key` 决定。
 *
 * 取值写入 `.capitalist/workers/<id>/record.json` 与监工记录，属历史兼容面：只增不改，旧任务根中
 * 的取值须能读回。命令行不暴露该取值，由宿主环境判定。
 */
export type WorkerHost = string;

// 启动工作进程的入参。
export interface LaunchOptions {
  root: string;
  target: string;
  host: WorkerHost;
  dispatch: Dispatch;
  // 显式指定可执行文件，跳过 PATH 探测
  bin?: string;
  // 由监工预先分配，便于领单与启动失败时对账
  id?: string;
  // 透传给宿主的模型名。不指定时用宿主默认配置。
  model?: string | undefined;
  // 推理强度；不指定时用宿主默认。
  effort?: string | undefined;
  // 自定义启动命令模板（含 {prompt}）。已指定时不按 host 拼参数。
  cmd?: string | undefined;
  /**
   * 已选定的会话。
   *
   * 调度层在领单前需判定会话能否启动（被占用时本轮不启动，领单后再退出会将派单记为失败），
   * 因此由调用方传入；未传入时按派单自行查询一次。
   */
  session?: WorkerSession | undefined;
  /**
   * 宿主登录态中的访问令牌。
   *
   * 只用于写入子进程环境，变量名由 impl 的 `authEnvVar` 声明；不写日志、不写工作进程记录。
   * 默认不传表示沿用宿主登录态。
   */
  token?: string | undefined;
}

// 相位；仅存在于进程内，不写入记录。
export type WorkerRuntimePhase = "starting" | "running" | "exited" | "failed" | "terminated" | "unconfirmed";

// 终止结果；前四个与 `WorkerTerminateService` 的 `killTree` 同值域，`unowned` 表示无可终止的句柄。
export type TermResult = "gone" | "term" | "kill" | "unconfirmed" | "unowned";

// 退出事件；命中 `error` 事件时 `failed` 为 true，此时 code 恒为 -1。
export interface WorkerExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  failed: boolean;
}

/**
 * 一次启动的进程句柄：子进程、相位、退出码与监听退订收在同一个对象里。
 * 记录仍由调度层写；按 pid 的跨进程终止无法取得句柄，继续走 `WorkerTerminateService` 的 `killTree`。
 */
export class WorkerHandle {
  readonly id: string;
  readonly pid: number;
  readonly log: string;
  // 刚登记的工作进程记录。
  readonly record: WorkerRecord;
  // 是否持有可终止的句柄；可见窗口的 pid 属 cmd.exe，为 false。
  readonly owned: boolean;

  #phase: WorkerRuntimePhase = "starting";
  #exitCode: number | null = null;
  #exitListeners: ((e: WorkerExit) => void)[] = [];
  #unsubs: (() => void)[] = [];
  #silentTimer: NodeJS.Timeout | null = null;
  #lastBeat = 0;
  #terminating: TermResult | null = null;

  private constructor(record: WorkerRecord, owned: boolean) {
    this.id = record.id;
    this.pid = record.pid;
    this.log = record.log;
    this.record = record;
    this.owned = owned;
  }

  get phase(): WorkerRuntimePhase {
    return this.#phase;
  }

  get exitCode(): number | null {
    return this.#exitCode;
  }

  // 登记退出回调，返回退订函数；相位已终态时立即同步回调一次，调用方不必为“已结束”单独写分支。
  onExit(cb: (e: WorkerExit) => void): () => void {
    if (this.#settled()) {
      cb({code: this.#exitCode, signal: null, failed: this.#phase === "failed"});
      return () => {
      };
    }
    this.#exitListeners.push(cb);
    return () => {
      const i = this.#exitListeners.indexOf(cb);
      if (i >= 0) this.#exitListeners.splice(i, 1);
    };
  }

  // 终止本次启动的进程；幂等，第二次返回首次结果，不再发信号。不改记录：终止的语义因调用方而异。
  terminate(reason: string): TermResult {
    if (!this.owned) return "unowned";
    if (this.#terminating) return this.#terminating;
    const res = WorkerTerminateService.of().killTree(this.pid);
    this.#terminating = res;
    try {
      WorkerFilesModel.of().append(this.log, `[terminate] ${reason}\n`);
    } catch {
      // 日志写失败不影响终止结果
    }
    if (!this.#settled()) this.#phase = res === "unconfirmed" ? "unconfirmed" : "terminated";
    return res;
  }

  // 退订：逆序执行监听与静默自检的撤销，清空回调表。幂等，不杀进程。
  dispose(): void {
    for (const off of [...this.#unsubs].reverse()) {
      try {
        off();
      } catch { /* 单个撤销失败不阻塞其余 */
      }
    }
    this.#unsubs = [];
    this.#exitListeners = [];
  }

  // 两个入口共用：注入派单/会话/任务根/监工 pid，以及宿主声明的令牌变量（只进子进程环境）。
  static #extraEnv(id: string, opts: LaunchOptions): Record<string, string> {
    const env: Record<string, string> = {
      CAPITALIST_WORKER_ID: id,
      CAPITALIST_DISPATCH_ID: opts.dispatch.id,
      CAPITALIST_SESSION_ID: id,
      // 任务根：hook 据此定位 .capitalist/workers/<id>/record.json 并续写心跳。
      CAPITALIST_ROOT: opts.root,
      // 监工 pid：父进程被强杀后 hook 据此自查是否已成孤儿（见 host/orphanGuard.ts）；注入的是监工进程号。
      CAPITALIST_SUPERVISOR_PID: String(process.pid),
    };
    // 令牌只进子进程环境，变量名由 impl 声明；未声明的宿主不注入，行为与之前一致。
    if (opts.token) {
      const authVar = AgentRegistry.of().byId(opts.host)?.worker?.authEnvVar;
      if (authVar) env[authVar] = opts.token;
    }
    return env;
  }

  // 相位是否已到终态。
  #settled(): boolean {
    const p = this.#phase;
    return p === "exited" || p === "failed" || p === "terminated" || p === "unconfirmed";
  }

  // 结算本次启动：定相位与退出码，依次调用并清空退出回调；静默自检保留到触发或 `dispose`。
  #settle(code: number | null, signal: NodeJS.Signals | null, failed: boolean): void {
    if (this.#settled()) return;
    this.#exitCode = failed ? -1 : code;
    this.#phase = failed || code !== 0 ? "failed" : "exited";
    const listeners = this.#exitListeners;
    this.#exitListeners = [];
    for (const cb of listeners) {
      try {
        cb({code: this.#exitCode, signal, failed});
      } catch { /* 单个回调异常不影响其余监听 */
      }
    }
  }

  /**
   * 启动一个工作进程，输出直接落到 `workers/<id>.log`。
   * 监工不解析工作进程的自然语言输出，只接受写回 `.capitalist/` 的结构化结果（report / ask / block）；解析 stdout 会将判定与措辞绑定。
   */
  static start(opts: LaunchOptions): WorkerHandle {
    const id = opts.id ?? WorkerRegistryService.of().newWorkerId(opts.root, opts.dispatch.id);
    const log = WorkersModel.of().workerLogPath(opts.root, id);
    WorkerFilesModel.of().touch(log);

    // 同一任务的重派与暂停恢复续接同一条会话；换代只发生在上下文满与闲置过久两种情形。
    const session = opts.session ?? WorkerCommand.of().resolveSession(opts.root, opts.dispatch);
    if (session.blockedBy) throw new Error(`会话不可启动：${session.blockedBy}`);
    const prompt = session.resume
      ? ResumePromptService.of().buildResumePrompt({root: opts.root, target: opts.target, id, dispatch: opts.dispatch})
      : FirstPromptService.of().buildPrompt({root: opts.root, target: opts.target, id, dispatch: opts.dispatch});

    // 每单一份说明，落成 `.capitalist/workers/<workerId>/brief.md`；写入失败不影响启动，正文已内联在 prompt 里。
    WorkerCommand.of().writeWorkerBrief(opts.root, id, prompt);

    const custom = opts.cmd ? WorkerCommand.of().parseWorkerCmd(opts.cmd, prompt) : null;
    const located = custom?.bin || opts.bin || WorkerCommand.of().findBin(opts.host);
    if (!located) throw new Error(`找不到 ${opts.host} 可执行文件：该宿主不能作为工作进程启动，改用 --worker-cmd`);

    // 宿主可以将 shim 换成直接可 spawn 的入口（Windows 的 .cmd 包装脚本在受限环境里会失效）；`--worker-cmd` 由调用方显式指定，不改写。
    const program = custom
      ? null
      : WorkerCommand.of().workerImpl(opts.host)?.worker?.program?.({
      bin: located,
      dir: dirname(located),
      platform: process.platform,
    }) ?? null;
    let bin = program?.bin ?? located;
    let preArgs = program?.args ?? [];

    // 脚本入口（测试替身、自建包装）交给当前 node 执行。Windows 上带 shebang 的 .js
    // 不是可执行格式，直接 spawn 会 EFTYPE。
    if (/\.(?:js|cjs|mjs)$/i.test(bin)) {
      preArgs = [bin, ...preArgs];
      bin = process.execPath;
    }

    // Windows 上 .cmd 必须经 shell。prompt 统一经 stdin 传递：写入 argv 会让 CLI 在多参数组合下静默无响应，而 stdin 是明确支持的管道写法。
    const shell = WorkerCommand.of().needsShell(bin, opts.host);
    const stdinArgs = custom ? null : WorkerCommand.of().buildArgsStdin(opts.host, opts.model, session, opts.effort);
    const viaStdin = stdinArgs !== null;
    const rawArgs = custom
      ? custom.args
      : [...preArgs, ...(stdinArgs ?? WorkerCommand.of().buildArgs(opts.host, prompt, opts.model, session, opts.effort))];
    const args = shell ? rawArgs.map((a) => ShellUtils.quoteArg(a)) : rawArgs;

    const extraEnv = WorkerHandle.#extraEnv(id, opts);

    const banner = [
      `[launch] ${new Date().toISOString()} host=${opts.host} dispatch=${opts.dispatch.id} shard=${opts.dispatch.shard ?? ""}`,
      `[launch] bin=${bin}${shell ? "（经 shell）" : ""}${viaStdin ? " prompt=stdin" : " prompt=argv"}`,
      // 模型与会话写入日志一行：`.cmd` shim 下 argv 会被包装，命令行不足以核对实际使用的模型与续接的会话。
      `[launch] model=${opts.model ?? "（宿主默认）"} session=${session.id}${session.resume ? " resume" : " new"} lane=${session.resume ? "续" : "新"}`,
      `[launch] dropped-env=${WorkerCommand.of().droppedHostEnv().length} 个宿主变量（${WorkerCommand.of().envDropPrefixes().join(" / ")}）`,
      "",
    ].join("\n");
    try {
      WorkerFilesModel.of().append(log, banner);
    } catch {
      // 日志写失败不影响工作进程
    }

    let bytesAtLaunch = 0;
    try {
      bytesAtLaunch = WorkerFilesModel.of().size(log);
    } catch {
      // 读取失败时按 0 计，自检会将整份 banner 视为正文，结果偏保守
    }

    // 工作进程的 stdout/stderr 经管道回到父进程再写入日志：宿主持有日志 fd 时不写输出，故不能将 fd 直接交给宿主。
    // 管道随父进程退出而断开，工作进程再写 stdout 会 EPIPE；由 orphanGuard 注入 CAPITALIST_SUPERVISOR_PID 自查父进程存活，父进程不在即退出。
    const spawnEnv = WorkerCommand.of().workerEnv(extraEnv);
    const child = spawn(bin, args, {
      cwd: opts.root,
      env: spawnEnv,
      shell,
      // Windows 上不带这一项会弹出控制台窗口，工作进程是后台进程，不需要窗口。
      windowsHide: true,
      // stdin 必须是管道：部分宿主首次进入目录会交互式询问是否信任文件，非交互模式无 TTY 时会持续等待、零输出。
      stdio: ["pipe", "pipe", "pipe"],
      // POSIX 上独立成组：worker 与它拉起的全部后代共享组号，清理时按组结束，不依赖父子链是否完整。
      // Windows 上 detached 会新分配控制台并弹窗，保持 false，那边由 `taskkill /T` 按树结束。
      detached: process.platform !== "win32",
    });

    // prompt 经 stdin 传递时，这里写入的是完整派单；否则仅写入一个回车，用于确认目录信任。
    if (child.stdin) {
      try {
        if (viaStdin) {
          child.stdin.write(prompt.endsWith("\n") ? prompt : `${prompt}\n`);
        } else if (WorkerCommand.of().workerImpl(opts.host)?.workspace) {
          // 声明了 workspace 的宿主会先问“是否信任这些文件”，非交互模式无 TTY，
          // 一次回车即默认确认；否则进程会持续等待。
          child.stdin.write("\n");
        }
        child.stdin.end();
      } catch {
        // 工作进程可能已退出，写 stdin 失败交给 exit 事件判定
      }
    }

    // 输出转发：两个流分开落盘。stdout 是协议通道（`--output-format stream-json` 时一行一个事件），stderr 是诊断通道。
    // 宿主的运维噪声与异常栈走 stderr，归入 `<worker>.log.err` 供排查，主日志只留协议内容。
    const appendToLog = (chunk: Buffer | string): void => {
      try {
        WorkerFilesModel.of().append(log, chunk);
      } catch {
        // 日志写失败不影响工作进程
      }
    };
    const errLog = `${log}.err`;
    const appendToErr = (chunk: Buffer | string): void => {
      try {
        WorkerFilesModel.of().append(errLog, chunk);
      } catch {
        // 诊断通道写失败同样不影响工作进程
      }
    };
    /*
     * 每段输出后补一次心跳，不依赖宿主 hook（配置丢失或宿主升级时 hook 可能整段不触发，而输出正常）。
     * 落盘间隔取 2 秒：每块输出均改写工作进程记录会拖慢调度轮次，并与 hook 的写入互相覆盖；判活阈值是分钟级。首次输出将状态从 starting 置为 running。
     */
    const beatFromOutput = (): void => {
      const now = Date.now();
      if (now - handle.#lastBeat < 2_000) return;
      handle.#lastBeat = now;
      const rec = WorkersModel.of().loadWorker(opts.root, id);
      if (!rec || (rec.status !== WORKER_STATUS.starting && rec.status !== WORKER_STATUS.running)) return;
      try {
        WorkersModel.of().touchWorker(opts.root, id, rec.status === WORKER_STATUS.starting ? {status: WORKER_STATUS.running} : {});
      } catch {
        // 心跳写失败不影响工作进程与输出转发
      }
      // 首输出即进入运行态；相位仅存在于进程内，记录的 status 由上述 touch 写入。
      if (rec.status === WORKER_STATUS.starting && handle.#phase === "starting") handle.#phase = "running";
    };
    const onStdout = (chunk: Buffer | string): void => {
      appendToLog(chunk);
      beatFromOutput();
    };
    const onStderr = (chunk: Buffer | string): void => {
      appendToErr(chunk);
      beatFromOutput();
    };
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);

    // 启动失败是异步事件（ENOENT 之类），不捕获会以未捕获异常结束监工进程。
    // 只标相位与记录，不触发退出回调：与现状一致，这条路径不将派单判为失败。
    const onError = (err: Error): void => {
      handle.#phase = "failed";
      handle.#exitCode = -1;
      const rec = WorkersModel.of().loadWorker(opts.root, id);
      if (rec) WorkersModel.of().saveWorker(opts.root, {...rec, status: WORKER_STATUS.failed, exit_code: -1});
      try {
        WorkerFilesModel.of().append(log, `[launch error] ${err.message}\n`);
      } catch {
        // 日志写失败不影响判定
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => handle.#settle(code, signal, false);
    child.on("error", onError);
    child.on("exit", onExit);

    const now = new Date().toISOString();
    const record: WorkerRecord = {
      id,
      host: opts.host,
      pid: child.pid ?? 0,
      session: id,
      ai_session: session.id,
      dispatch: opts.dispatch.id,
      shard: opts.dispatch.shard ?? "",
      started_at: now,
      heartbeat_at: now,
      heartbeat_ts: Date.now() / 1000,
      status: WORKER_STATUS.starting,
      log,
      mode: "background",
      supervisor_pid: process.pid,
    };
    WorkersModel.of().registerWorker(opts.root, record);
    const handle = new WorkerHandle(record, true);
    handle.#unsubs.push(
      () => child.stdout?.off("data", onStdout),
      () => child.stderr?.off("data", onStderr),
      () => child.off("error", onError),
      () => child.off("exit", onExit),
    );
    handle.#silentTimer = WorkerStartProbe.of().watchSilentStart(log, bytesAtLaunch, child, args, spawnEnv);
    handle.#unsubs.push(() => {
      if (!handle.#silentTimer) return;
      clearTimeout(handle.#silentTimer);
      handle.#silentTimer = null;
    });

    return handle;
  }

  /**
   * 以独立控制台窗口启动工作进程（可见模式）；窗口内是交互式会话，目录信任询问、工具权限审批、登录异常等卡点直接显现。
   * 环境变量随 spawn 的 env 传入并被新控制台继承，令牌不出现在命令行、不落盘。
   * 派单说明写入 `<id>.prompt.md`，窗口内首条消息只引用该路径；正文含引号与换行，直接拼入命令行会被 cmd.exe 截断。
   * 进程 detach 且 unref：监工退出后窗口仍保留，由使用者自行关闭。
   */
  static startVisible(opts: LaunchOptions): WorkerHandle {
    // 整个函数依赖 cmd.exe、.cmd 脚本、chcp 与 pause，无跨平台实现。
    // 调用方（loop.ts）已按平台回落，这里直接 throw，比 spawn 出 ENOENT、只留一条 error 事件更易定位。
    if (process.platform !== "win32") {
      throw new Error("可见窗口模式依赖 cmd.exe，仅 Windows 可用；其他平台用后台模式。");
    }
    const id = opts.id ?? WorkerRegistryService.of().newWorkerId(opts.root, opts.dispatch.id);
    const log = WorkersModel.of().workerLogPath(opts.root, id);
    WorkerFilesModel.of().ensureDir(dirname(log));

    const bin = opts.bin || (opts.cmd ? WorkerCommand.of().parseWorkerCmd(opts.cmd, "").bin : WorkerCommand.of().findBin(opts.host));
    if (!bin) throw new Error(`找不到 ${opts.host} 可执行文件：该宿主不能作为工作进程启动，改用 --worker-cmd`);

    // 与后台模式同一条会话规则。
    const session = opts.session ?? WorkerCommand.of().resolveSession(opts.root, opts.dispatch);
    if (session.blockedBy) throw new Error(`会话不可启动：${session.blockedBy}`);
    const prompt = session.resume
      ? ResumePromptService.of().buildResumePrompt({root: opts.root, target: opts.target, id, dispatch: opts.dispatch})
      : FirstPromptService.of().buildPrompt({root: opts.root, target: opts.target, id, dispatch: opts.dispatch});
    const promptFile = join(dirname(log), `${id}.prompt.md`);
    try {
      WorkerFilesModel.of().append(promptFile, prompt);
    } catch (err) {
      throw new Error(`派单说明写入失败：${TextUtils.errText(err)}`);
    }
    // 提示词指向 `.capitalist/workers/<id>/brief.md`，此入口也要写入，否则该路径无内容。
    WorkerCommand.of().writeWorkerBrief(opts.root, id, prompt);

    // 与后台模式同规则：令牌只进子进程环境，不写入下述 .cmd 脚本。
    const extraEnv = WorkerHandle.#extraEnv(id, opts);

    // 首条消息保持单行，只指向派单文件；模型随后自行读取全文。
    const firstMessage = `读取 ${promptFile} 并严格按其中内容执行，这是该派单的说明。`;

    // 启动过程写成脚本文件，不将整串命令直接拼入 cmd /k：命令串里有中文、引号与 &&，
    // 直接拼接会受 cmd 代码页与引号剥离规则影响，出错时窗口随即关闭。脚本加 pause 让报错留在窗口内可读。
    const scriptPath = join(dirname(log), `${id}.launch.cmd`);
    const script = [
      "@echo off",
      "chcp 65001 >nul",
      `title capitalist ${id}`,
      `cd /d "${opts.root}"`,
      `echo [capitalist] worker ${id}`,
      `echo [capitalist] dispatch ${opts.dispatch.id} / shard ${opts.dispatch.shard ?? "-"}`,
      `echo [capitalist] closing this window does NOT report failure.`,
      `echo [capitalist] if aborted, run: capitalist report ${opts.dispatch.id} failed --note "aborted"`,
      "echo.",
      `"${bin}" "${firstMessage}"`,
      "echo.",
      `echo [capitalist] worker exited, code %ERRORLEVEL%`,
      "pause",
      "",
    ].join("\r\n");
    try {
      WorkerFilesModel.of().write(scriptPath, script);
    } catch (err) {
      throw new Error(`启动脚本写入失败：${TextUtils.errText(err)}`);
    }

    // 以 detached 方式启动新控制台执行启动脚本：
    // - detached + stdio ignore 让工作进程脱离父控制台，Windows 为其分配独立控制台（即新窗口）；
    // - 不用 `start`：标题参数必须带引号，argv 转义会破坏该参数，且无控制台的父进程里 start 会持续等待；
    // 不开 /MAX：工作进程窗口只用于查看卡点，不占满屏幕。
    const child = spawn("cmd.exe", ["/k", `${id}.launch.cmd`], {
      cwd: dirname(log),
      env: WorkerCommand.of().workerEnv(extraEnv),
      detached: true,
      stdio: "ignore",
      // 例外：可见窗口模式需要显示窗口（spawn-allow-visible）；除此之外仓库里所有 spawn/spawnSync 均必须 windowsHide: true。
      windowsHide: false,
    });
    child.unref();

    // 启动失败是异步事件：不捕获会以未捕获异常结束监工进程。窗口模式的 pid 属于
    // cmd.exe，开窗后即退出，所以这里只将记录标 failed，存活判断仍交给 report。
    let handle: WorkerHandle | null = null;
    child.on("error", (err) => {
      if (handle) {
        handle.#phase = "failed";
        handle.#exitCode = -1;
      }
      const rec = WorkersModel.of().loadWorker(opts.root, id);
      if (rec) WorkersModel.of().saveWorker(opts.root, {...rec, status: WORKER_STATUS.failed, exit_code: -1});
      try {
        WorkerFilesModel.of().append(log, `[launch error] ${err.message}\n`);
      } catch {
        // 日志写失败不影响判定
      }
    });

    try {
      WorkerFilesModel.of().append(
        log,
        [
          `[launch] ${new Date().toISOString()} host=${opts.host} dispatch=${opts.dispatch.id} shard=${opts.dispatch.shard ?? "-"}`,
          `[launch] bin=${bin} 模式=可见窗口（cmd start）`,
          `[launch] prompt=${promptFile}`,
          `[launch] command=cmd /k ${id}.launch.cmd（cwd=${dirname(log)}）`,
          "",
        ].join("\n"),
      );
    } catch {
      // 日志写失败不影响工作进程
    }

    const now = new Date().toISOString();
    const record: WorkerRecord = {
      id,
      host: opts.host,
      pid: child.pid ?? 0,
      session: id,
      ai_session: session.id,
      dispatch: opts.dispatch.id,
      shard: opts.dispatch.shard ?? "",
      started_at: now,
      heartbeat_at: now,
      heartbeat_ts: Date.now() / 1000,
      status: WORKER_STATUS.starting,
      log,
      mode: "visible",
      supervisor_pid: process.pid,
    };
    WorkersModel.of().registerWorker(opts.root, record);
    // 可见窗口不持有工作进程句柄：pid 属 cmd.exe，开窗即退出，结束与否只认工作进程写回的 report。
    handle = new WorkerHandle(record, false);
    return handle;
  }
}
