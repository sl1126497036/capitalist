/** 调度启动引导：初始化实例租约、通道状态与首轮阶段上下文，产出 Booted。只在进程启动时调用，不参与每轮判定。 */

import {HostDetectGateway} from "../../adapter/agent/HostDetectGateway";
import {ClockUtils} from "../../kernel/util/ClockUtils";
import {LIMITS, EFFORT_LEVELS, LoopConfigService} from "./LoopConfigService";
import {SUPERVISOR_STATUS, SupervisorRecordModel, SupervisorRecord} from "../../model/record/SupervisorRecordModel";
import {WorkerModelSwapModel} from "../../model/record/WorkerModelSwapModel";
import {WORKER_STATUS, WorkersModel, WorkerRecord} from "../../model/record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {TextUtils} from "../../kernel/util/TextUtils";
import {Lang} from "../../kernel/Lang";
import {AgentRegistry} from "../../adapter/agent/AgentRegistry";
import {AUTH_REQUIRED_TEXT, FaultService} from "../channel/FaultService";
import {DirectivesModel} from "../../model/dispatch/DirectivesModel";
import {DirectivesService} from "./DirectivesService";
import {TakeoverModel} from "../../model/dispatch/TakeoverModel";
import {StuckService, LIMITS as STUCK_LIMITS} from "../worker/StuckService";
import {type Policy, PolicyModel} from "../../model/policy/PolicyModel";
import {LeaseModel} from "../../model/policy/LeaseModel";
import {ChannelGateService} from "./ChannelGateService";
import {ChannelModel} from "../../model/message/ChannelModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {LedgerModel} from "../../model/record/LedgerModel";
import {type PauseFile, PauseModel} from "../../model/record/PauseModel";
import {PauseService} from "./PauseService";
// 文件写锁供调度查询占用，避免派单命中已被占用的文件。
import {FileLockModel} from "../../model/record/FileLockModel";
import {IdLockTimeoutError, IdLockModel} from "../../model/record/IdLockModel";
import {LocalGuardRules} from "../../model/rules/LocalGuardRules";
import {LIMITS as GUARD_LIMITS} from "../../model/guard/Limits";
import {MemoryService} from "../context/MemoryService";
import {MemoryModel} from "../../model/record/MemoryModel";
import {AttachmentsRules} from "../../model/rules/AttachmentsRules";
import {MessagesModel} from "../../model/message/MessagesModel";
import {TasksModel} from "../../model/record/TasksModel";
import {PreemptModel} from "../../model/dispatch/PreemptModel";
import {TreeRebuildService} from "./TreeRebuildService";
import {NewDispatchModel} from "../../model/dispatch/NewDispatchModel";
import {GroupOpsModel} from "../../model/dispatch/GroupOpsModel";
import {BoardRuntimeService} from "./board/BoardRuntimeService";
import {TickService} from "./TickService";
import {StallService} from "./StallService";
import {ReapService, killWorkerPid} from "./worker/ReapService";
import {BoardStampService} from "./board/BoardStampService";
import type {SupervisorOptions} from "./Types";
import {FailureCascadeService} from "./failure/FailureCascadeService";
import {RecoverPhase} from "./phases/RecoverPhase";
import {TickMetaPhase} from "./phases/TickMetaPhase";
import {DirectivesPhase} from "./phases/DirectivesPhase";
import {LoopQueriesService} from "./LoopQueriesService";
import {InboxService} from "./InboxService";
import {SummaryService} from "./SummaryService";
import {CopyStandardService} from "./CopyStandardService";
import {LoopWorkerTerminateService} from "./worker/LoopWorkerTerminateService";
import {ForestAnomaliesService} from "./ForestAnomaliesService";
import {DependencyRules} from "../../model/rules/DependencyRules";
import {PathLayoutModel} from "../../model/record/PathLayoutModel";
import {QuotaService} from "./QuotaService";
import {TaskStateModel} from "../../model/record/TaskStateModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {WorkerRegistryService} from "../worker/WorkerRegistryService";
import {DispatchWriteModel} from "../../model/dispatch/DispatchWriteModel";
import type {TaskState} from "../../kernel/Types";
import {DisposeService} from "../DisposeService";
import {ReapOrphansService} from "../worker/ReapOrphansService";
import {WorkerGuardService} from "../worker/WorkerGuardService";
import {SessionLaneService} from "../judge/SessionLaneService";
import {ModelPolicyService} from "../judge/ModelPolicyService";
import {UsageService} from "../usage/UsageService";
import {RootService} from "../bootstrap/RootService";
import {StatusLineService} from "../StatusLineService";
import {ReopenDispatchService} from "../ReopenDispatchService";
import {WorkerCommand} from "../worker/WorkerCommand";
import {WorkerHandle, type WorkerHost} from "../worker/WorkerHandle";
import {BLOCKER_MARKER, BlockerPromptService} from "../worker/prompts/BlockerPromptService";
import {OfficialTokenService} from "../channel/OfficialTokenService";
import {HostPaths} from "../../adapter/agent/HostPaths";
import type {DispatchEx, WorkerSpawnOpts} from "./actions/Types";
import {PauseFileService} from "./actions/shared/PauseFileService";
import {LoopIdsService} from "./actions/shared/LoopIdsService";
import {DispatchMetaService} from "./actions/shared/DispatchMetaService";
import {RetryStatsService} from "./actions/shared/RetryStatsService";
import {SchedulingStepService} from "./phases/scheduling/SchedulingStepService";
import {SchedulingThrottle} from "./phases/scheduling/SchedulingThrottle";
import {RuntimeMutable} from "./RuntimeMutable";
import type {TickRuntime} from "./phases/Types";


// 启动成功后的产物：调度运行时与信号处理器清理入口。
export interface Booted {
  rt: TickRuntime;
  onSignal: () => void;
  onBeforeExit: () => void;
}

// 启动参数归一后的固定值。
interface BootFlags {
  tickSec: number;
  workerTimeoutSec: number;
  stuckSec: number;
  spawnWorkers: boolean;
}

// 进程级停止标志：信号处理器写、阶段与驱动器读同一份。
interface StopState {
  stopping: boolean;
}

// 前置准备完成的启动上下文，可写记录。
interface BootSeed {
  flags: BootFlags;
  host: WorkerHost;
  effort: string;
  capacity0: number;
}

export class BootService {
  private static instance: BootService | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): BootService {
    return (BootService.instance ??= new BootService());
  }

  private resolveBootFlags(opts: SupervisorOptions): BootFlags {
    return {
      tickSec: opts.tickSec ?? LIMITS.defaultTick,
      workerTimeoutSec: opts.workerTimeoutSec ?? LIMITS.defaultWorkerTimeout,
      stuckSec: StuckService.of().normalizeStuckSec(opts.stuckSec ?? process.env.CAPITALIST_STUCK_SEC ?? STUCK_LIMITS.defaultStuckSec),
      spawnWorkers: opts.spawnWorkers !== false,
    };
  }

  /**
   * 选工作进程宿主。
   *
   * 工作进程仅从当前宿主所属的产品族中选取。跨族选用会借用另一个产品线的登录态，
   * 表现是“界面显示已登录、派单却报 Authentication required”。
   */
  private pickWorkerHost(opts: SupervisorOptions, out: (s: string) => void, detail: (s: string) => void, spawnWorkers: boolean): WorkerHost | number {
    const host = opts.workerHost ?? WorkerCommand.of().detectWorkerHost();
    if (spawnWorkers && !host && !opts.workerCmd) {
      const cur = HostDetectGateway.of().currentHost();
      const scope = cur ? AgentRegistry.of().siblings(cur) : AgentRegistry.of().workerHosts();
      const options = scope
        .filter((impl) => impl.worker?.detectPriority !== undefined)
        .map((impl) => impl.worker?.key ?? impl.id);
      const curLabel = AgentRegistry.of().byId(cur)?.label ?? cur ?? Lang.of().t("unjudged", "未判定");
      detail(
        options.length
          ? Lang.of().t(`[supervisor] no worker entry found among the family of host ${curLabel}; one of these is required: ${options.join(" / ")}.`, `[监工] 当前宿主 ${curLabel} 的同族中未找到可用的工作进程入口：需要下列之一：${options.join(" / ")}。`)
          : Lang.of().t(`[supervisor] host ${curLabel} has no family worker entry and will not cross families: CLIs of other products do not share login state.`, `[监工] 当前宿主 ${curLabel} 无同族的工作进程入口，且不跨族选用工作进程：其他产品族的 CLI 不共用登录态。`),
      );
      out(Lang.of().t("[supervisor] Install a family CLI and retry, or pass --worker-cmd with the start command.", "[监工] 安装同族 CLI 后重试，或用 --worker-cmd 给出启动命令。"));
      out(Lang.of().t("[supervisor] Or use --no-spawn: the supervisor only dispatches; another session claims work with capitalist next.", "[监工] 也可以改用 --no-spawn：监工只派单，由另一个会话通过 capitalist next 领取派单。"));
      return 1;
    }
    // 未指定也未探测到时，仍要记一个宿主值：--no-spawn 模式下宿主值仅作记录，不启动进程。
    const curHost = HostDetectGateway.of().currentHost();
    const scoped = curHost ? [AgentRegistry.of().byId(curHost), ...AgentRegistry.of().siblings(curHost)] : AgentRegistry.of().workerHosts();
    const chosenHost: WorkerHost =
      // 显式传入的值先归一到 impl 声明的规范 key，避免将别名写进状态与日志。
      (host ? WorkerCommand.of().workerImpl(host)?.worker?.key : undefined) ??
      scoped.find((impl) => impl?.worker?.detectPriority !== undefined)?.worker?.key ??
      AgentRegistry.of().workerHosts()[0]?.worker?.key ??
      "custom";
    if (opts.workerHost && !WorkerCommand.of().workerImpl(opts.workerHost)) {
      out(`[监工] 未知宿主：${opts.workerHost}。可用：${AgentRegistry.of().workerHosts().map((i) => i.worker?.key).join(" / ")}`);
      return 1;
    }
    return chosenHost;
  }

  // 推理强度：非法值只提示并按默认值继续，不阻断启动。
  private resolveEffort(opts: SupervisorOptions, detail: (s: string) => void): string {
    const effort = LoopConfigService.of().normalizeEffort(opts.workerEffort);
    if (effort.bad) {
      detail(
        `[监工] --effort ${String(opts.workerEffort)} 不是合法值（${EFFORT_LEVELS.join(" / ")}），改用 ${effort.value}。`,
      );
    }
    return effort.value;
  }

  /*
   * 令牌缺失只提示，不阻断：宿主登录态在部分环境下仍然可用，阻断会挡住正常启动。
   * 缺失的原因是启动命令读取登录态时授权被拒或超时。
   */
  private warnMissingToken(opts: SupervisorOptions, chosenHost: WorkerHost, spawnWorkers: boolean, detail: (s: string) => void): void {
    if (!spawnWorkers || opts.token || !OfficialTokenService.of().tokenInjectionEnabled()) return;
    const authVar = AgentRegistry.of().byId(chosenHost)?.worker?.authEnvVar;
    if (authVar && !OfficialTokenService.of().officialAccessToken()) {
      detail("[监工] 未取到宿主令牌：派单与对话会因登录状态失效中止。重新执行启动命令，在授权弹窗中选择“本次会话内始终允许”。");
    }
  }

  /**
   * 实例互斥：租约记录任务根持有者，检查先于 supervisor.json 的单实例检查。
   * 持有者进程仍在即拒绝接管，不按心跳窗口判断（超时可能只是仍在执行长调用）；pid 已消失时按常规接管。
   * 两个监工循环共用一个任务根会重复派单、重复启动工作进程。
   */
  private checkInstanceHold(
    opts: SupervisorOptions,
    out: (s: string) => void,
    detail: (s: string) => void,
  ): number | { leaseTask: string; prevLease: ReturnType<LeaseModel["readLease"]> } {
    const leaseTask = LeaseModel.of().leaseTaskName(opts.root);
    const prevLease = LeaseModel.of().readLease(opts.root, leaseTask);
    if (prevLease && prevLease.status === "running" && ProcessStore.of().pidAlive(prevLease.pid) && !opts.force) {
      detail(
        Lang.of().t(
          `[supervisor] instance lease held: pid ${prevLease.pid}, started at ${ClockUtils.dateTimeOf(prevLease.started_at)} (.capitalist/locks/${leaseTask}.lock).`,
          `[监工] 任务根已有实例持有租约：pid ${prevLease.pid}，启动于 ${ClockUtils.dateTimeOf(prevLease.started_at)}（.capitalist/locks/${leaseTask}.lock）。`,
        ),
      );
      detail(
        Lang.of().t(
          "[supervisor] that process is still running; not taking over. To force a takeover: run capitalist supervise-stop first, or use --force.",
          "[监工] 进程仍在运行，不接管。需要强制接管时：先执行 capitalist supervise-stop，或使用 --force。",
        ),
      );
      return 1;
    }
    const existing = SupervisorRecordModel.of().loadSupervisor(opts.root);
    if (
      existing &&
      existing.status === "running" &&
      existing.pid !== process.pid &&
      ProcessStore.of().pidAlive(existing.pid) &&
      !opts.force
    ) {
      detail(
        Lang.of().t(
          `[supervisor] already running (pid ${existing.pid}, tick ${existing.ticks}). Before taking over: capitalist supervise-stop, or --force.`,
          `[监工] 已有监工在运行（pid ${existing.pid}，第 ${existing.ticks} 轮）。接管前执行 capitalist supervise-stop，或加 --force。`,
        ),
      );
      const liveBoard = String(existing.board_url ?? "").trim();
      if (liveBoard) out(Lang.of().t(`[supervisor] host: ${liveBoard}`, `[监工] 看板：${liveBoard}`));
      return 1;
    }
    SupervisorRecordModel.of().clearStopFlag(opts.root);
    // 重新启动即重新试一次：上次的通道不可用记录不应挡住本次启动。
    ChannelGateService.of().markChannelUp(opts.root);
    return {leaseTask, prevLease};
  }

  // 接管租约：旧实例心跳已超窗但进程仍在时先标 superseded，再写自己的租约。
  private takeOverLease(
    opts: SupervisorOptions,
    leaseTask: string,
    prevLease: ReturnType<LeaseModel["readLease"]>,
    tickSec: number,
    detail: (s: string) => void,
  ): ReturnType<LeaseModel["newInstanceLease"]> {
    const myLease = LeaseModel.of().newInstanceLease(process.pid, Math.max(tickSec * 3, 30));
    if (prevLease && prevLease.status === "running" && ProcessStore.of().pidAlive(prevLease.pid)) {
      // 进程仍在但心跳已超窗：取代前先将停滞实例标为下线。
      LeaseModel.of().writeLease(opts.root, leaseTask, {
        ...prevLease,
        status: "superseded",
        superseded_at: new Date().toISOString(),
        superseded_by: myLease.instance_id,
      });
      LedgerModel.of().recordEvent(opts.root, "instance_superseded", {
        instance: prevLease.instance_id,
        pid: prevLease.pid,
        started_at: prevLease.started_at,
        superseded_by: myLease.instance_id,
        forced: opts.force === true,
      });
      detail(
        Lang.of().t(
          `[supervisor] previous instance ${prevLease.instance_id} (pid ${prevLease.pid}) heartbeat timed out; marked superseded and taking over`,
          `[监工] 旧实例 ${prevLease.instance_id}（pid ${prevLease.pid}）心跳已超时，标记 superseded 并接管`,
        ),
      );
    }
    LeaseModel.of().writeLease(opts.root, leaseTask, myLease);
    return myLease;
  }

  // 工作区准备：部分宿主首次进入目录会停在信任确认，信任确认由 impl 的 workspace facet 处理。
  private prepareWorkspace(
    opts: SupervisorOptions,
    chosenHost: WorkerHost,
    spawnWorkers: boolean,
    out: (s: string) => void,
    detail: (s: string) => void,
  ): void {
    if (!spawnWorkers) return;
    const workspace = WorkerCommand.of().workerImpl(chosenHost)?.workspace;
    if (!workspace) return;
    const r = workspace.prepare(opts.root);
    if (r.added) out(Lang.of().t(`[supervisor] ${r.message}`, `[监工] ${r.message}`));
    else if (!r.ok)
      detail(
        Lang.of().t(
          `[supervisor] workspace not fully prepared (startup not affected, but the host may stop at a confirmation page): ${r.message}`,
          `[监工] 工作区准备未完成（不影响启动，但可能停在确认页）：${r.message}`,
        ),
      );
  }

  // 读任务根状态与守卫；不可读时给出退出码。
  private loadBootState(opts: SupervisorOptions, out: (s: string) => void): number | {
    state0: TaskState;
    policy0: Policy
  } {
    const state0 = TaskStateModel.of().load(opts.root);
    const policy0 = state0
      ? PolicyModel.of().loadPolicy(state0.policy_path) ?? PolicyModel.of().loadPolicy(state0.policy, HostPaths.of().skillDirs())
      : null;
    if (!state0 || !policy0) {
      out(Lang.of().t("[supervisor] task root state or guard unreadable, exiting", "[监工] 任务根状态或守卫不可读，退出"));
      return 1;
    }
    return {state0, policy0};
  }

  /**
   * 启动等同一次暂停调度：不派单、不改变执行流程，等用户恢复。判据是“有无未结派单”，不是“有无待办”。
   * 有未结派单则先停上次退出留下的存活进程，再写暂停与打标记；无未结派单时只清理孤儿进程。
   * @returns 是否还有待办，作为 `standby` 初值。
   */
  private settleStartupPause(opts: SupervisorOptions, state0: TaskState, detail: (s: string) => void): boolean {
    // 排空式停止的临时开关仅用于退出前不再派新派单，不跨进程生效；先清理再由本函数重新判定。
    if (PauseModel.of().readPause(opts.root)?.by === "supervisor") PauseService.of().resumeAll(opts.root, "startup");

    const pendingWork0 = LoopQueriesService.of().hasPendingWork(opts.root, state0);
    if (!pendingWork0) {
      detail("[监工] 无待办任务：待命在线（不派单、不轮询），等待派单");
    } else if (PauseModel.of().hasUnfinishedDispatches(opts.root)) {
      // 崩溃退出时清理未完成，工作进程可能仍在运行；接管前先停，否则恢复后会重复执行同一派单。
      LoopWorkerTerminateService.of().stopLiveWorkers(opts.root, detail);
      const paused = PauseService.of().pauseAll(opts.root, "startup", "监工启动：调度暂停，恢复后按原状态继续");
      detail(
        Lang.of().t(
          `[supervisor] ${paused.marked} unfinished dispatches paused (running ${paused.origins.running}, retry-waiting ${paused.origins.retry}, queued ${paused.origins.queued}); resume from the board to continue them`,
          `[监工] ${paused.marked} 条未完成派单已暂停（运行中 ${paused.origins.running}、待重派 ${paused.origins.retry}、排队 ${paused.origins.queued}）。看板“恢复调度”按原状态继续。`,
        ),
      );
    } else {
      LoopWorkerTerminateService.of().stopLiveWorkers(opts.root, detail);
      // 无未结派单不因启动设置临时开关；用户手动设置的暂停不在启动时清除，并说明暂停仍然有效。
      detail(
        PauseModel.of().readPause(opts.root)
          ? "[监工] 无未完成的派单：沿用已有的暂停调度，新建派单以暂停态入队"
          : "[监工] 无未完成的派单：不写暂停，按调度继续",
      );
    }
    return pendingWork0;
  }

  // 启动时的监工记录：宿主、模型、并行度与各类开关一次写定。
  private initialRecord(p: {
    opts: SupervisorOptions;
    flags: BootFlags;
    host: WorkerHost;
    effort: string;
    state0: TaskState;
    policy0: Policy;
    capacity0: number;
  }): SupervisorRecord {
    const {opts, flags, host, effort, state0, policy0, capacity0} = p;
    return {
      pid: process.pid,
      status: SUPERVISOR_STATUS.running,
      started_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
      heartbeat_ts: Date.now() / 1000,
      target: state0.target,
      policy: policy0.name,
      tick_sec: flags.tickSec,
      worker_timeout_sec: flags.workerTimeoutSec,
      stuck_sec: flags.stuckSec,
      ticks: 0,
      max_workers: capacity0,
      worker_host: flags.spawnWorkers ? host : "none",
      // 启动时的宿主声明落盘：重启后的看板与独立进程按同一份声明选凭证族与对话通道。
      ...(HostDetectGateway.of().currentHost() ? {host: HostDetectGateway.of().currentHost() as string} : {}),
      // 只记令牌有无，供登录态检查判断监工通道；值不进文件。
      ...(opts.token ? {token_injected: true} : {}),
      effort,
      // 监工对话层模型；空为宿主默认。
      supervisor_model: String(opts.supervisorModel ?? "").trim(),
      // 默认模型与追加黑名单只认平台 impl 声明的模型命名。
      ...(String(opts.defaultModel ?? "").trim() ? {default_model: String(opts.defaultModel).trim()} : {}),
      ...(String(opts.modelDenylist ?? "").trim()
        ? {model_denylist: String(opts.modelDenylist).split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean)}
        : {}),
      // 监工对话上下文配置上限，与模型实际上限取小后作为面板显示值与超限阈值。
      supervisor_context_limit: Math.max(
        1,
        Math.round(Number(opts.supervisorContextLimit ?? GUARD_LIMITS.defaultSupervisorContextLimit) || GUARD_LIMITS.defaultSupervisorContextLimit),
      ),
      // --force 同时清熔断，避免上一次失败计数挡住重试。
      ...(opts.force ? {retry_from: new Date().toISOString()} : {}),
    };
  }

  // `--force` 清熔断须落到计数起算点：仅写 retry_from 不清 shardRetry 计数，重派上限仍成立。
  private clearRetryFrom(opts: SupervisorOptions): void {
    TaskStateModel.of().update(opts.root, (s) => {
      const map = {...((s.retry_resets as Record<string, string> | undefined) ?? {})};
      map["*"] = new Date().toISOString();
      s.retry_resets = map;
    });
  }

  // 启动横幅：记忆、目标与守卫、工作进程方式与检查节奏。
  private printBootBanner(p: {
    root: string;
    opts: SupervisorOptions;
    flags: BootFlags;
    state0: TaskState;
    policy0: Policy;
    host: WorkerHost;
    wopts: WorkerSpawnOpts;
    capacity0: number;
    detail: (s: string) => void;
  }): void {
    const {opts, flags, state0, policy0, host, wopts, capacity0, detail} = p;
    // 记忆按任务根存于 `.capitalist/config/memory.json`，启动时加载一次并裁掉过期 / 超限条目，不清空、不重置。
    const mem = MemoryModel.of().primeMemory(opts.root);
    if (mem.length) {
      const habits = mem.filter((e) => e.kind === "habit").length;
      detail(`[监工] 记忆 ${mem.length} 条（习惯 ${habits} / 卡点 ${mem.length - habits}）已加载`);
    }
    detail(`[监工] 目标：${state0.target} ｜ 守卫：${policy0.name}（${policy0.domain || "未标注领域"}）`);
    detail(
      `[监工] 工作进程：${flags.spawnWorkers ? `${host}（自动启动）` : "外部会话 capitalist next 领单"} ｜ 并行 ${capacity0} 个`,
    );
    detail(`[监工] 每 ${flags.tickSec} 秒检查一次；工作进程超过 ${flags.workerTimeoutSec} 秒无进展即判为受阻。Ctrl-C 停止。`);
    if (flags.spawnWorkers) {
      detail("[监工] 工作进程沿用宿主登录态，认证由宿主 CLI 完成");
      if (wopts.visible) detail("[监工] 启动方式：可见窗口（每个工作进程独占一个控制台，卡点直接可见）");
    }
  }

  // 退出清理表：看板端口与工作进程登记于此，各退出路径共用同一段收尾；只登记已创建的资源。
  private registerBootResources(opts: SupervisorOptions, board: ReturnType<BoardRuntimeService["createBoardRuntime"]>, detail: (s: string) => void): void {
    DisposeService.of().registerDisposer("board", () => {
      board.close();
    });
    DisposeService.of().registerDisposer("workers", () => {
      // `--once` 只运行一轮判定，工作进程须继续做完当前派单。
      if (!opts.once) LoopWorkerTerminateService.of().terminateWorkers(opts.root, detail);
    });
    DisposeService.of().registerDisposer("guard", () => {
      // 正常退出时终止守护：工作进程已回收，守护继续运行会重复回收并写冗余记录。
      if (!opts.once) WorkerGuardService.of().stopGuard(opts.root, process.pid);
    });
  }

  // 启动清理：原子写残留、历史工作进程记录、上一轮遗留进程、存量记录结构。任一步失败均不阻断启动。
  private startupMaintenance(opts: SupervisorOptions, out: (s: string) => void, detail: (s: string) => void): void {
    // 清理原子写残留的 `*.tmp`（mtime 超过 10 分钟），不误删正在写的文件；按批封顶，未清完的留到下次启动。
    try {
      const pruned = JsonFileUtils.of().pruneTempFiles(PathLayoutModel.of().allDirs(opts.root));
      if (pruned.removed > 0) {
        detail(`[监工] 已清理 ${pruned.removed} 个原子写残留的临时文件`);
        if (pruned.truncated) {
          detail("[监工] 残留较多，本轮已清理部分；下次启动继续（不影响本轮派单）");
        }
      }
    } catch (err) {
      out(Lang.of().t(`[supervisor] failed to clean temp files (startup not affected): ${TextUtils.errText(err)}`, `[监工] 清理临时文件失败（不影响启动）：${TextUtils.errText(err)}`));
    }

    // 回收历史工作进程记录（每条派单一组 json + log），避免 listWorkers 与看板快照反复读取。
    // 规则见 pruneWorkers：运行中的不删、最近 50 条不删、24 小时内的不删。
    try {
      const prunedW = WorkerRegistryService.of().pruneWorkers(opts.root);
      if (prunedW.removed > 0) {
        detail(`[监工] 已回收 ${prunedW.removed} 条历史工作进程记录（保留 ${prunedW.kept} 条）`);
      }
    } catch (err) {
      out(Lang.of().t(`[supervisor] failed to prune worker records (startup not affected): ${TextUtils.errText(err)}`, `[监工] 回收工作进程记录失败（不影响启动）：${TextUtils.errText(err)}`));
    }

    // 进入调度循环前回收上一轮遗留的工作进程：监工被强杀时不执行信号处理器，detached 工作进程
    // 不会随父进程退出，因此派单前先清理孤儿进程，避免新旧进程处理同一派单。归属不明的不处理。
    try {
      const reaped = ReapOrphansService.of().reapOrphans(opts.root, detail);
      if (reaped.length > 0) {
        detail(`[监工] 启动清理：回收 ${reaped.length} 个上一轮遗留的工作进程（事件 worker_reaped 已入记录）`);
      }
    } catch (err) {
      out(Lang.of().t(`[supervisor] failed to reap orphan processes (startup not affected): ${TextUtils.errText(err)}`, `[监工] 清理孤儿进程失败（不影响启动）：${TextUtils.errText(err)}`));
    }

    // 首个调度轮次前修复存量记录结构：重派与重试会给同一件事留下多行，`parent` 只在建派单时写入一次，
    // 会形成互不相连的根。未完工派单超过一个且全无父节点时按正文归组重建（判据见 `looksFlat`），只运行一次。
    try {
      const rebuilt = TreeRebuildService.of().autoRebuild(opts.root);
      if (rebuilt) {
        LedgerModel.of().recordEvent(opts.root, "tree_rebuilt", {note: rebuilt});
        detail(`[监工] ${rebuilt}`);
      }
    } catch (err) {
      out(Lang.of().t(`[supervisor] failed to rebuild the dispatch tree (startup not affected): ${TextUtils.errText(err)}`, `[监工] 重建派单树失败（不影响启动）：${TextUtils.errText(err)}`));
    }
  }

  /**
   * 启动守护进程监控本进程：硬杀时不执行信号处理器，工作进程自检与启动时清理孤儿进程均覆盖不到。
   * 守护是脱离会话的 detached 进程，发现监工进程不存在即回收工作进程并退出；`--once` 不启动守护。
   */
  private ensureGuardDaemon(opts: SupervisorOptions, out: (s: string) => void, detail: (s: string) => void): void {
    if (opts.once) return;
    try {
      const g = WorkerGuardService.of().ensureGuard(opts.root);
      if (g.pid > 0) {
        detail(
          g.spawned
            ? `[监工] 已启动守护进程（pid ${g.pid}）：本进程遭强杀时由守护进程回收工作进程`
            : `[监工] 守护进程已运行中（pid ${g.pid}），沿用`,
        );
      } else {
        detail(
          Lang.of().t(
            "[supervisor] guard daemon not started (entry path unknown): if this process is force killed, workers can only be reaped on the next startup",
            "[监工] 守护进程未启动（未取得入口路径）：强制终止本进程后工作进程只能等下次启动清理孤儿。",
          ),
        );
      }
    } catch (err) {
      out(Lang.of().t(`[supervisor] failed to start the guard daemon (startup not affected): ${TextUtils.errText(err)}`, `[监工] 启动守护进程失败（不影响启动）：${TextUtils.errText(err)}`));
    }
  }

  // 信号与退出钩子：自然 exit 也走同一 dispose（幂等），与 finally 不冲突。
  private installProcessHooks(stop: StopState, out: (s: string) => void): {
    onSignal: () => void;
    onBeforeExit: () => void
  } {
    const onSignal = (): void => {
      stop.stopping = true;
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    const onBeforeExit = (): void => {
      for (const f of DisposeService.of().disposeAll("beforeExit")) out(Lang.of().t(`[supervisor] exit cleanup failed: ${f}`, `[监工] 退出清理失败：${f}`));
    };
    process.on("beforeExit", onBeforeExit);
    return {onSignal, onBeforeExit};
  }

  // 组装阶段表运行时：跨轮不变或可变，进程内一份；阶段实现与顺序见 loop/phases/。
  private buildRuntime(p: {
    opts: SupervisorOptions;
    out: (s: string) => void;
    detail: (s: string) => void;
    seed: BootSeed;
    wopts: WorkerSpawnOpts;
    leaseTask: string;
    myLease: ReturnType<LeaseModel["newInstanceLease"]>;
    policy0: Policy;
    board: ReturnType<BoardRuntimeService["createBoardRuntime"]>;
    printStatus: ReturnType<StatusLineService["createStatusReporter"]>;
    rec: SupervisorRecord;
    standby: boolean;
    stop: StopState;
  }): TickRuntime {
    const {opts, out, detail, seed, wopts, leaseTask, myLease, policy0, board, printStatus, rec, standby, stop} = p;
    const m = RuntimeMutable.create();
    return {
      root: opts.root,
      opts,
      out,
      detail,
      chosenHost: seed.host,
      wopts,
      spawnWorkers: seed.flags.spawnWorkers,
      tickSec: seed.flags.tickSec,
      workerTimeoutSec: seed.flags.workerTimeoutSec,
      stuckSec: seed.flags.stuckSec,
      maxWorkers: Math.max(1, opts.workers ?? LIMITS.defaultWorkers),
      leaseTask,
      myLease,
      policy0,
      board,
      printStatus,
      rec,
      hot: m.hot,
      lastPolicyError: m.lastPolicyError,
      recentChangeTicks: m.recentChangeTicks,
      concurrencyOverride: m.concurrencyOverride,
      // 信号处理器写的是外层 `stopping`，阶段与驱动器读同一份。
      get stopping() {
        return stop.stopping;
      },
      set stopping(v: boolean) {
        stop.stopping = v;
      },
      boardDownTicks: m.boardDownTicks,
      lastHookHeal: m.lastHookHeal,
      stall: m.stall,
      standby,
      doneAnnounced: false,
      prevLive: [],
      wrapUpRunning: false,
      throttle: new SchedulingThrottle(),
      deps: {step: (input) => SchedulingStepService.of().step(input)},
    };
  }


  // 建根、接管租约、准备工作区。返回 number 表示启动失败退出码。
  private async prepareRoot(
    opts: SupervisorOptions,
    held: { leaseTask: string; prevLease: ReturnType<LeaseModel["readLease"]> },
    flags: BootFlags,
    host: WorkerHost,
    out: (s: string) => void,
    detail: (s: string) => void,
  ): Promise<number | ReturnType<LeaseModel["newInstanceLease"]>> {
    // 监工建根。工作进程不参与这一步。
    const boot = await RootService.of().ensureRoot(opts);
    if (!boot.ok) {
      out(boot.message);
      return 1;
    }
    if (boot.created) detail(Lang.of().t(`[supervisor] task root created: ${opts.root}`, `[监工] 已建任务根：${opts.root}`));
    const myLease = this.takeOverLease(opts, held.leaseTask, held.prevLease, flags.tickSec, detail);
    this.prepareWorkspace(opts, host, flags.spawnWorkers, out, detail);
    return myLease;
  }

  // 前置准备：参数、宿主、租约、任务根状态与上一轮收尾。返回 number 表示启动失败退出码。
  private async prepareBoot(
    opts: SupervisorOptions,
    out: (s: string) => void,
    detail: (s: string) => void,
  ): Promise<
    | number
    | {
    seed: BootSeed;
    wopts: WorkerSpawnOpts;
    leaseTask: string;
    myLease: ReturnType<LeaseModel["newInstanceLease"]>;
    state0: TaskState;
    policy0: Policy;
    pendingWork0: boolean;
    printStatus: ReturnType<StatusLineService["createStatusReporter"]>;
  }
  > {
    const flags = this.resolveBootFlags(opts);
    const host = this.pickWorkerHost(opts, out, detail, flags.spawnWorkers);
    if (typeof host === "number") return host;
    const effort = this.resolveEffort(opts, detail);
    const wopts: WorkerSpawnOpts = {
      model: opts.workerModel,
      effort,
      cmd: opts.workerCmd,
      visible: opts.workerVisible === true,
      token: opts.token,
    };
    this.warnMissingToken(opts, host, flags.spawnWorkers, detail);

    const held = this.checkInstanceHold(opts, out, detail);
    if (typeof held === "number") return held;
    const myLease = await this.prepareRoot(opts, held, flags, host, out, detail);
    if (typeof myLease === "number") return myLease;

    const loaded = this.loadBootState(opts, out);
    if (typeof loaded === "number") return loaded;
    const pendingWork0 = this.settleStartupPause(opts, loaded.state0, detail);
    // 并行度上限只由用户设定（--workers 或运行时指令），不按分片数取小；命令行默认取 3。
    // 不 spawn 时并行度记 0，fillSlots 直接返回，派单留在 open 等外部领取。
    const capacity0 = flags.spawnWorkers ? Math.max(1, opts.workers ?? LIMITS.defaultWorkers) : 0;
    // 状态行：去重与首行“已启动”均由 statusLine 处理，本函数每轮只询问一次。
    const printStatus = StatusLineService.of().createStatusReporter(opts.root, out);
    return {
      seed: {flags, host, effort, capacity0},
      wopts,
      leaseTask: held.leaseTask,
      myLease,
      state0: loaded.state0,
      policy0: loaded.policy0,
      pendingWork0,
      printStatus,
    };
  }

  // 启动装配：解析参数、接管互斥、建根、起看板、清理残留、组装 TickRuntime。返回 number 表示启动失败退出码。
  async run(opts: SupervisorOptions): Promise<Booted | number> {
    const out = opts.out ?? ((s: string) => process.stdout.write(`${s}\n`));
    /*
     * 终端分两级：`out` 报用户要知道的事（看板地址、状态、错误），`detail` 报运行细节。
     * 细节默认不打印：启动时十余行参数会将关键状态行挤出屏幕。
     */
    const verbose = opts.verbose ?? process.env.CAPITALIST_VERBOSE === "1";
    const detail = (s: string): void => {
      if (verbose) out(s);
    };
    // 退出清理表是模块级单例，复位以免同进程内重复调用时沿用上一轮的“已清理”标记。
    DisposeService.of().__resetDisposers();

    const p = await this.prepareBoot(opts, out, detail);
    if (typeof p === "number") return p;

    let rec: SupervisorRecord = this.initialRecord({opts, ...p.seed, state0: p.state0, policy0: p.policy0});
    SupervisorRecordModel.of().saveSupervisor(opts.root, rec);
    if (opts.force) this.clearRetryFrom(opts);
    this.printBootBanner({
      root: opts.root,
      opts,
      flags: p.seed.flags,
      state0: p.state0,
      policy0: p.policy0,
      host: p.seed.host,
      wopts: p.wopts,
      capacity0: p.seed.capacity0,
      detail
    });

    // 看板随监工起停、按构建产物重启；启动失败只报一行原因，不阻断监工。
    // 起服务、热重载、可唤醒的空闲等待均在 BoardRuntime 内，tick 的 T3 阶段共用这一份。
    const board = BoardRuntimeService.of().createBoardRuntime({root: opts.root, opts, out, detail});
    // 起服务；地址既输出到终端（运行时内打印），也写入 supervisor.json 供 `capitalist status` 使用。
    const boardUrl = await board.start();
    if (boardUrl) {
      rec = {...rec, board_url: boardUrl};
      SupervisorRecordModel.of().saveSupervisor(opts.root, rec);
    }

    const stop: StopState = {stopping: false};
    const {onSignal, onBeforeExit} = this.installProcessHooks(stop, out);
    this.registerBootResources(opts, board, detail);
    this.startupMaintenance(opts, out, detail);
    this.ensureGuardDaemon(opts, out, detail);

    const rt = this.buildRuntime({
      opts,
      out,
      detail,
      seed: p.seed,
      wopts: p.wopts,
      leaseTask: p.leaseTask,
      myLease: p.myLease,
      policy0: p.policy0,
      board,
      printStatus: p.printStatus,
      rec,
      standby: !p.pendingWork0,
      stop,
    });
    return {rt, onSignal, onBeforeExit};
  }
}
