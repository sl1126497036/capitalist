// 调度发布阶段：按槽位将就绪派单启动为工作进程，处理槽位占用与去重。

import {DirectiveRefRules} from "../../../../model/rules/DirectiveRefRules";
import {PrerequisitesRules} from "../../../../model/rules/PrerequisitesRules";
import {DispatchPatchModel} from "../../../../model/dispatch/DispatchPatchModel";
import {WorkerSeqModel} from "../../../../model/record/WorkerSeqModel";
import {
  SUPERVISOR_STATUS,
  SupervisorRecordModel,
  SupervisorRecord
} from "../../../../model/record/SupervisorRecordModel";
import {WorkerModelSwapModel} from "../../../../model/record/WorkerModelSwapModel";
import {WORKER_STATUS, WorkersModel, WorkerRecord} from "../../../../model/record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../../../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS} from "../../../../model/record/DispatchStatusModel";
import {TextUtils} from "../../../../kernel/util/TextUtils";
import {Lang} from "../../../../kernel/Lang";
import {AgentRegistry} from "../../../../adapter/agent/AgentRegistry";
import {AUTH_REQUIRED_TEXT, FaultService} from "../../../channel/FaultService";
import {DirectivesModel} from "../../../../model/dispatch/DirectivesModel";
import {DirectivesService} from "../../DirectivesService";
import {AskHoldService} from "../../AskHoldService";
import {GuardHoldService} from "../../../guard/GuardHoldService";
import {canHibernateAfterAskExit} from "../../../../domain/ask/AskExitRules";
import {TakeoverModel} from "../../../../model/dispatch/TakeoverModel";
import {StuckService, LIMITS as STUCK_LIMITS} from "../../../worker/StuckService";
import {type Policy, PolicyModel} from "../../../../model/policy/PolicyModel";
import {LeaseModel} from "../../../../model/policy/LeaseModel";
import {ChannelGateService} from "../../ChannelGateService";
import {ChannelModel} from "../../../../model/message/ChannelModel";
import {JsonFileUtils} from "../../../../kernel/util/JsonFileUtils";
import {LedgerModel} from "../../../../model/record/LedgerModel";
import {type PauseFile, PauseModel} from "../../../../model/record/PauseModel";
// 文件写锁供调度查询占用，避免派单命中占用中的文件。
import {FileLockModel} from "../../../../model/record/FileLockModel";
import {IdLockTimeoutError, IdLockModel} from "../../../../model/record/IdLockModel";
import {LocalGuardRules} from "../../../../model/rules/LocalGuardRules";
import {LIMITS as GUARD_LIMITS} from "../../../../model/guard/Limits";
import {MemoryService} from "../../../context/MemoryService";
import {MemoryModel} from "../../../../model/record/MemoryModel";
import {AttachmentsRules} from "../../../../model/rules/AttachmentsRules";
import {MessagesModel} from "../../../../model/message/MessagesModel";
import {TasksModel} from "../../../../model/record/TasksModel";
import {PreemptModel} from "../../../../model/dispatch/PreemptModel";
import {TreeRebuildService} from "../../TreeRebuildService";
import {NewDispatchModel} from "../../../../model/dispatch/NewDispatchModel";
import {GroupOpsModel} from "../../../../model/dispatch/GroupOpsModel";
import {BoardRuntimeService} from "../../board/BoardRuntimeService";
import {TickService} from "../../TickService";
import {StallService} from "../../StallService";
import type {TickRuntime} from "../Types";
import {ReapService} from "../../worker/ReapService";
import {BoardStampService} from "../../board/BoardStampService";
import {EFFORT_LEVELS, LoopConfigService} from "../../LoopConfigService";
import type {SupervisorOptions} from "../../Types";
import {FailureCascadeService} from "../../failure/FailureCascadeService";
import {RecoverPhase} from "../RecoverPhase";
import {TickMetaPhase} from "../TickMetaPhase";
import {DirectivesPhase} from "../DirectivesPhase";
import {LoopQueriesService} from "../../LoopQueriesService";
import {InboxService} from "../../InboxService";
import {SummaryService} from "../../SummaryService";
import {CopyStandardService} from "../../CopyStandardService";
import {LoopWorkerTerminateService} from "../../worker/LoopWorkerTerminateService";
import {ForestAnomaliesService} from "../../ForestAnomaliesService";
import {DependencyRules} from "../../../../model/rules/DependencyRules";
import {PathLayoutModel} from "../../../../model/record/PathLayoutModel";
import {QuotaService} from "../../QuotaService";
import {TaskStateModel} from "../../../../model/record/TaskStateModel";
import {ProcessStore} from "../../../../domain/worker/ProcessStore";
import {WorkerRegistryService} from "../../../worker/WorkerRegistryService";
import {DispatchWriteModel} from "../../../../model/dispatch/DispatchWriteModel";
import type {TaskState} from "../../../../kernel/Types";
import {DisposeService} from "../../../DisposeService";
import {ReapOrphansService} from "../../../worker/ReapOrphansService";
import {WorkerGuardService} from "../../../worker/WorkerGuardService";
import {SessionLaneService} from "../../../judge/SessionLaneService";
import {ModelPolicyService} from "../../../judge/ModelPolicyService";
import {UsageService} from "../../../usage/UsageService";
import {RootService} from "../../../bootstrap/RootService";
import {StatusLineService} from "../../../StatusLineService";
import {ReopenDispatchService} from "../../../ReopenDispatchService";
import {WorkerCommand} from "../../../worker/WorkerCommand";
import {WorkerHandle, type WorkerHost} from "../../../worker/WorkerHandle";
import {BLOCKER_MARKER, BlockerPromptService} from "../../../worker/prompts/BlockerPromptService";
import {OfficialTokenService} from "../../../channel/OfficialTokenService";
import {HostPaths} from "../../../../adapter/agent/HostPaths";
import type {DispatchEx, WorkerSpawnOpts} from "../../actions/Types";
import {PauseFileService} from "../../actions/shared/PauseFileService";
import {ActionLogService} from "../../actions/shared/ActionLogService";
import {LoopIdsService} from "../../actions/shared/LoopIdsService";
import {DispatchMetaService} from "../../actions/shared/DispatchMetaService";
import {RetryStatsService} from "../../actions/shared/RetryStatsService";
import {SlotPlanningService} from "./SlotPlanningService";
import {PreemptService} from "./PreemptService";

export class WorkerLaunchService {
  private static instance: WorkerLaunchService | null = null;

  /** 进程内单例。服务不持有状态，root 通过参数传入，多个任务根共用同一实例。 */
  static of(): WorkerLaunchService {
    return (WorkerLaunchService.instance ??= new WorkerLaunchService());
  }

  // 领单先于启动工作进程：启动失败的派单不保留为 open 状态而被重复领取。
  // 启动前的拦截：暂停派单、并发名额已满、同一分片已有存活进程。命中任一条件即本轮不启动。
  blockedBeforeLaunch(root: string, d: Dispatch, capacity: number): boolean {
    // 暂停派单不启动。fillSlots 已过滤，此处拦截其他入口：重派、补投递、看板指令均经过 launch。
    if (DispatchReadsModel.of().dispatchPaused(d)) return true;
    /*
     * 同一任务同时只允许一个进行中的派单：这些派单共用一条会话和同一批文件，
     * 并行执行会让两个进程同时写入上下文与产出，事后也无法从记录区分各自改动。
     */
    const taskNo = TasksModel.of().taskNoOfDispatchId(String(d.id ?? ""));
    if (taskNo > 0) {
      const busy = DispatchReadsModel.of().readDispatches(root).find(
        (x) =>
          x.id !== d.id &&
          TasksModel.of().taskNoOfDispatchId(String(x.id ?? "")) === taskNo &&
          (x.status === DISPATCH_STATUS.claimed ||
            x.status === DISPATCH_STATUS.reported ||
            x.status === DISPATCH_STATUS.review),
      );
      if (busy) {
        LedgerModel.of().recordEventThrottled(
          root,
          "chain_busy_refused",
          {dispatch: d.id, task: taskNo, running: busy.id, status: busy.status},
          {key: d.id, windowMs: 5 * 60_000},
        );
        ActionLogService.of().detail(`[监工] ${d.id} 暂不启动：同一任务 ${busy.id} 仍在进行中（${busy.status}）`);
        return true;
      }
    }
    /*
     * 任何入口启动前均按名额判定：运行中进程 + 已领单但未写入记录 + 待裁决，超出上限时留在队列，等待下一轮。
     * 将判定放在 launch 而非仅放在 fillSlots，重派、补投递与看板指令经过同一入口时便不会绕过上限；
     * 诊断/修复派单沿用既有的单独名额（capacity + 1）。
     */
    const special = d.role === "fix" || d.role === "diagnose";
    const cap = special ? capacity + 1 : capacity;
    if (SlotPlanningService.of().occupiedSlots(root, DispatchReadsModel.of().readDispatches(root)) >= cap) {
      ActionLogService.of().detail(`[监工] ${d.id} 暂不启动：并发名额已满（${cap}），留在队列等待`);
      return true;
    }
    // 同一分片已有存活进程时拒绝再次启动。返回 false 后本轮不再寻找下一个 open 派单，这条派单留待下一轮调度。
    const dup = WorkersModel.of().listWorkers(root).find((w) => PreemptService.of().occupiesLane(w, d));
    if (!dup) return false;
    // 同一派单在窗口内反复命中同一 dup 时，按派单 id 节流记录。
    LedgerModel.of().recordEventThrottled(
      root,
      "duplicate_launch_refused",
      {
        dispatch: d.id,
        shard: d.shard ?? "",
        existing_worker: dup.id,
        existing_pid: dup.pid,
      },
      {key: d.id, windowMs: 5 * 60_000},
    );
    ActionLogService.of().detail(`[监工] 拒绝启动：${d.shard || "整个派单"} 已有存活的工作进程 ${dup.id}（pid ${dup.pid}）`);
    return true;
  }

  /**
   * 进程号与领单在同一临界区内完成：进程号一经算出便先写入派单的 worker 字段，
   * 后来者读取到的已占用号集合必然包含刚写入的号，不会有两个进程同时取得 `2-P1`。
   * 锁键带任务号（`worker-2`），不同任务的启动互不排队。
   */
  allocateWorker(
    root: string,
    d: Dispatch,
    out: (s: string) => void,
  ): { id: string; claimed: Dispatch | null } | { stop: true } {
    const taskNo = TasksModel.of().taskNoOfDispatchId(String(d.id ?? ""));
    const alloc = (): { id: string; claimed: Dispatch | null } => {
      const wid = WorkerRegistryService.of().newWorkerId(root, d.id);
      /*
       * 取号即占位；只有“取得了这条派单”才算真正用掉这个号。取不到或中途抛错时均立即释放，
       * 保证启动失败占用的号下次仍可使用（进程号不因失败而 +1）。
       */
      try {
        const c = DispatchWriteModel.of().claimDispatch(root, d.id, wid, wid);
        if (!c) WorkerSeqModel.of().releaseWorkerNo(root, wid);
        return {id: wid, claimed: c};
      } catch (e) {
        WorkerSeqModel.of().releaseWorkerNo(root, wid);
        throw e;
      }
    };
    try {
      return taskNo > 0 ? IdLockModel.of().withNoLock(root, `worker-${taskNo}`, alloc) : alloc();
    } catch (e) {
      if (e instanceof IdLockTimeoutError) {
        out(`[监工] 取进程号失败，本轮不启动：${e.message}`);
        return {stop: true};
      }
      throw e;
    }
  }

  /**
   * 模型优先级：worker_model.json（按分片定向、消费一次）> 派单固化模型 > 启动参数；
   * 重派仍使用同一 lane 的 --resume 以接续对话历史。
   * 三处来源统一归一化；未指定时用平台默认模型，不向宿主传空；命中禁用名单时回落到默认模型并记录事件。
   */
  takeModelFor(
    root: string,
    host: WorkerHost,
    claimed: Dispatch,
    d: Dispatch,
    wopts: WorkerSpawnOpts,
    workerId: string,
  ): string | undefined {
    const wantedModel = WorkerModelSwapModel.of().takeWorkerModel(root, claimed.shard ?? "") || (d as DispatchEx).model || wopts.model;
    const modelPick = ModelPolicyService.of().resolveModel({root, host, wanted: wantedModel});
    if (modelPick.denied) {
      LedgerModel.of().recordEvent(root, "model_denied", {
        dispatch: claimed.id,
        worker: workerId,
        wanted: modelPick.denied,
        used: modelPick.model ?? "",
        why: modelPick.why,
      });
      ActionLogService.of().detail(`[监工] ${modelPick.why}`);
    }
    return modelPick.model;
  }

  /**
   * 附件按声明重建，不从正文解析：派单 atts 优先（空数组表示明确不携带附件），其次是 src_msg 回查，
   * 再按本轮插话的 atts 或 msg_id 补入；顺序为固化附件 -> 本轮插话，不设数量上限。
   */
  takeAttachmentsFor(
    root: string,
    claimed: Dispatch,
    takenNow: ReturnType<DirectivesService["claimDirectives"]>,
  ): string[] {
    const srcMsg = String((claimed as DispatchEx).src_msg ?? "");
    const fromMessage = srcMsg ? MessagesModel.of().attachmentsOfMessage(root, srcMsg) : null;
    const attsField = Array.isArray(claimed.atts) ? claimed.atts.map((p) => String(p)) : null;
    const trusted = attsField !== null ? attsField : fromMessage;
    const fromDirectives = takenNow.flatMap((x) => {
      if (Array.isArray(x.atts)) return x.atts.map((p) => String(p));
      return x.msg_id ? (MessagesModel.of().attachmentsOfMessage(root, String(x.msg_id)) ?? []) : [];
    });
    const pool = [...new Set([...(trusted ?? []), ...fromDirectives].map((p) => String(p ?? "").trim()))].filter(Boolean);
    return pool;
  }

  /**
   * actionNow 写回记录：capitalist next、看板与 capitalist feed 读取派单上保存的那一份，不写入磁盘会与实际下发内容不一致。
   * atts 与 src_msgs 一并写回，字段与下发内容对齐，避免下次重派时因正文残留而丢弃附件；仅在变化时写入磁盘。
   */
  refreshLedgerAction(
    root: string,
    claimed: Dispatch,
    attsField: string[] | null,
    actionNow: string,
    declared: string[],
    takenNow: ReturnType<DirectivesService["claimDirectives"]>,
  ): string[] | undefined {
    const srcMsgs = takenNow.map((x) => String(x.msg_id ?? "")).filter(Boolean);
    const mergedMsgs = srcMsgs.length ? [...new Set([...(claimed.src_msgs ?? []), ...srcMsgs])] : claimed.src_msgs;
    const attsChanged = JSON.stringify(declared) !== JSON.stringify(attsField ?? null);
    if (actionNow !== claimed.action || attsChanged || srcMsgs.length > 0) {
      DispatchPatchModel.of().patchDispatch(root, claimed.id, {
        action: actionNow,
        atts: declared,
        ...DispatchMetaService.of().settlingTitle(claimed),
        ...(mergedMsgs && mergedMsgs.length ? {src_msgs: mergedMsgs} : {}),
      } as Partial<Dispatch>);
    }
    return mergedMsgs;
  }

  // 按窗口模式启动进程，落工作进程记录、补写抢占租约并记 `worker_start`。
  spawnWorker(
    root: string,
    state: TaskState,
    host: WorkerHost,
    id: string,
    claimed: Dispatch,
    actionNow: string,
    declared: string[],
    mergedMsgs: string[] | undefined,
    model: string | undefined,
    session: ReturnType<WorkerCommand["resolveSession"]>,
    wopts: WorkerSpawnOpts,
  ): ReturnType<typeof WorkerHandle.start> {
    const spawnOpts = {
      root,
      target: state.target,
      host,
      id,
      session,
      dispatch: {
        ...claimed,
        action: actionNow,
        atts: declared,
        ...(mergedMsgs && mergedMsgs.length ? {src_msgs: mergedMsgs} : {}),
      },
      model,
      effort: wopts.effort,
      cmd: wopts.cmd,
      // 令牌优先取启动时传入的令牌；未传入时取当前可用的令牌，取不到时按沿用宿主登录态处理。
      token: wopts.token ?? OfficialTokenService.of().officialAccessToken(),
    };
    // 可见窗口依赖 cmd.exe 与 .cmd，仅 Windows 可用；其他平台回落到后台模式。
    const wantVisible = wopts.visible && process.platform === "win32";
    if (wopts.visible && !wantVisible) {
      ActionLogService.of().detail(Lang.of().t("[supervisor] visible windows are Windows-only; starting in the background instead", "[监工] 可见窗口只在 Windows 可用，本次按后台模式启动。"));
    }
    const handle = wantVisible ? WorkerHandle.startVisible(spawnOpts) : WorkerHandle.start(spawnOpts);
    const {record} = handle;
    // 模型写入工作进程记录，供 capitalist workers 与看板读取。
    WorkersModel.of().saveWorker(root, {...record, model: model ?? ""} as WorkerRecord);
    // 立即执行派单腾出槽位时，租约的 worker 字段为空，此处补写实际进程 id。
    const leaseNow = PreemptModel.of().readPreemptLease(root);
    if (leaseNow && leaseNow.dispatch === claimed.id) {
      PreemptModel.of().savePreemptLease(root, {...leaseNow, worker: record.id});
    }
    LedgerModel.of().recordEvent(root, "worker_start", {
      worker: record.id,
      pid: record.pid,
      host,
      dispatch: claimed.id,
      shard: claimed.shard ?? "",
      model: model ?? "",
      mode: record.mode ?? "background",
      // 提问答复与权限裁决后的续接仍会启动新的 OS 进程，但看板不展示“启动进程”事件；来源由 resume_reason 区分。
      ...(claimed.silent_start === true ? {silent: true, resume_reason: claimed.resume_reason === "guard_release" ? "guard_release" : "ask_answer"} : {}),
    });
    if (claimed.silent_start === true) {
      DispatchPatchModel.of().patchDispatch(root, claimed.id, {silent_start: false, resume_reason: undefined});
    }
    ActionLogService.of().detail(
      `[监工] 启动工作进程 ${record.id}（pid ${record.pid}，${host}${
        record.mode === "visible" ? "，可见窗口" : ""
      }）-> ${claimed.id}${model ? ` 模型=${model}` : ""}`,
    );
    return handle;
  }

  // 进程退出：改写工作进程状态、写回会话占用，并立即判定进行中派单结束。
  onWorkerExit(root: string, claimed: Dispatch, id: string, code: number | null): void {
    const rec = WorkersModel.of().loadWorker(root, id);
    const exitingDispatch = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === claimed.id);
    const latestAsk =
      exitingDispatch && String(exitingDispatch.status ?? "") === DISPATCH_STATUS.claimed
        ? AskHoldService.of().decisionForDispatch(root, claimed.id)
        : undefined;
    const latestAskId = String(latestAsk?.id ?? "");
    // 只承接“转人工后当前进程正常结束回合”。监工在线答复、强杀、非零退出、停滞回收、让位和用户暂停仍走原退出逻辑。
    const askExit = canHibernateAfterAskExit({
      exitCode: code,
      workerActive: rec?.status === WORKER_STATUS.running,
      stopReason: rec?.stop_reason,
      recordedAskId: rec?.last_ask_id,
      currentAskId: latestAskId,
      awaitingUser: AskHoldService.of().isUserRoutedAsk(latestAsk),
    });
    const hibernateAskId = askExit ? latestAskId : "";
    // 权限申请转用户裁决期间，工作进程结束回合同样视为等待用户裁决：不按异常退出处理，派单由权限通道挂起。
    const pendingGuard =
      exitingDispatch && String(exitingDispatch.status ?? "") === DISPATCH_STATUS.claimed
        ? GuardHoldService.of().escalatedForDispatch(root, claimed.id)
        : undefined;
    const guardExit =
      !hibernateAskId &&
      code === 0 &&
      rec?.status === WORKER_STATUS.running &&
      !String(rec?.stop_reason ?? "") &&
      Boolean(pendingGuard);
    const guardId = guardExit ? String(pendingGuard?.id ?? "") : "";
    if (rec) {
      // 提问或等待权限裁决后结束回合属于等待，不写成异常退出；suspended 同样表示进程已结束但会话保留。
      if (rec.status !== WORKER_STATUS.suspended) {
        WorkersModel.of().saveWorker(root, {
          ...rec,
          status: hibernateAskId || guardId
            ? WORKER_STATUS.suspended
            : code === 0
              ? WORKER_STATUS.exited
              : WORKER_STATUS.failed,
          exit_code: code ?? -1
        });
      }
      // 上下文占用写回会话，供下次判定续接或换代；数值取自日志的 result 行，不估算。
      try {
        const u = UsageService.of().workerUsage(rec, DispatchReadsModel.of().readDispatches(root));
        SessionLaneService.of().recordLaneUsage(root, SessionLaneService.of().laneOfWorker(rec), {
          context_used: u.context_used,
          context_window: u.context_window,
          context_model: u.model,
          replied_at: u.replied_at,
        });
      } catch {
        // 日志未写完（进程被强杀）时读不到占用，留待下一次派单按未知处理。
      }
    }
    // 退出时立即结束：等待下一轮收割期间，该派单仍视为进行中，会阻止完成判定与重派。
    const cur = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === claimed.id);
    if (cur?.status !== DISPATCH_STATUS.claimed) return;
    if (hibernateAskId && AskHoldService.of().hibernateAfterAskExit(root, claimed.id, hibernateAskId) === hibernateAskId) {
      ActionLogService.of().detail(`[监工] 工作进程 ${id} 已在提问后停下，派单 ${claimed.id} 等待答复，答复后沿用原会话继续`);
      return;
    }
    if (guardId && GuardHoldService.of().holdWaitingDispatch(root, claimed.id, guardId)) {
      ActionLogService.of().detail(`[监工] 工作进程 ${id} 已停下，权限申请 ${guardId} 等待用户裁决；派单 ${claimed.id} 裁决后沿用原会话继续`);
      return;
    }
    const why = FailureCascadeService.of().workerExitReason(root, id, code);
    if (FaultService.of().isQuotaText(why)) QuotaService.of().markQuotaExhausted(root, why);
    FailureCascadeService.of().failDispatchAndJudge(root, claimed, why, ActionLogService.of().detail);
    // 结局由调度层写完：回收消息按裁决词区分“等待重派”与“不再重派”，不依据退出码猜测。
    const ended = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === claimed.id);
    LedgerModel.of().recordEvent(root, "dispatch_reaped", {
      dispatch: claimed.id,
      shard: claimed.shard ?? "",
      worker: id,
      exit_code: code ?? -1,
      reason: why,
      verdict: String(ended?.retry_verdict ?? ""),
    });
    // 登录态不可用时 failDispatchAndJudge 已判定失败，此处不提示等待重派。
    const tail = why === AUTH_REQUIRED_TEXT ? "已判定失败" : "已结束，等待重派";
    ActionLogService.of().detail(`[监工] 工作进程 ${id} 退出（code ${code ?? "?"}），派单 ${claimed.id} ${tail}`);
  }

  // 领单先于启动工作进程：启动失败的派单不保留为 open 状态而被重复领取。
  launch(
    root: string,
    policy: Policy,
    state: TaskState,
    d: Dispatch,
    host: WorkerHost,
    wopts: WorkerSpawnOpts,
    capacity: number,
    out: (s: string) => void,
  ): boolean {
    if (this.blockedBeforeLaunch(root, d, capacity)) return false;
    /*
     * 会话先于领单选定：会话仍被占用时本轮不启动，不领号也不写派单。
     * 领单后因会话不可用退出，派单会被记为一次失败，重试计数与退避均会失准。
     */
    const session = WorkerCommand.of().resolveSession(root, d);
    if (session.blockedBy) {
      ActionLogService.of().detail(`[监工] ${d.id} 暂不启动：${session.blockedBy}`);
      return false;
    }
    const alloc = this.allocateWorker(root, d, out);
    if ("stop" in alloc) return false;
    const id = alloc.id;
    const claimed = alloc.claimed;
    if (!claimed) {
      // 派单已被其他入口领走：本次未启动进程，号已释放，下次仍可使用同一个（失败不消耗进程号）。
      WorkerSeqModel.of().releaseWorkerNo(root, id);
      return true;
    }

    // 文件冲突由会话规避：同类任务共用一条会话，同一会话内串行持有文件。
    const model = this.takeModelFor(root, host, claimed, d, wopts, id);
    try {
      /*
       * 启动进程前领取一次插话：工作进程启动后追加的内容仅进入 direct 队列，不自动进入派单。
       * 验收清单只拼 done=false 的条目。
       */
      const takenNow = DirectivesService.of().claimDirectives(root, {
        shard: claimed.shard ?? "",
        dispatchId: claimed.id,
        // 按派生链领取：对 A 的追加只归入 A 链；无分片插队派单不传 lineage 会误归到其他派单。
        lineage: PrerequisitesRules.of().lineageOf(claimed),
        // 按会话键认领追加，键与看板显示的编号同源。
        lane: DirectiveRefRules.of().laneKeyOf(claimed as { shard?: string | null; lineage?: string; id?: string }),
      });
      /*
       * action 以守卫当前值为准，不使用派单快照：复用旧 open 派单重派时，快照仍是旧文字。
       * 分片已不在守卫中时回落到快照，且不再叠加验收清单，避免清单重复。
       */
      const declared = this.takeAttachmentsFor(root, claimed, takenNow);
      const composed = CopyStandardService.of().withCopyStandard(root, DirectivesModel.of().spliceDirectives(claimed.action, takenNow));
      // 先移除正文中的附件行，再按声明重建，否则会残留旧行。
      const stripped = AttachmentsRules.of().stripAttachments(composed);
      // 经验记忆在拼装动作时注入，而非建单时：建单后新学的卡点也能随本派单下发。
      const actionNow = MemoryService.of().withLessons(root, AttachmentsRules.of().withAttachmentLines(stripped, declared));
      const attsField = Array.isArray(claimed.atts) ? claimed.atts.map((p) => String(p)) : null;
      const mergedMsgs = this.refreshLedgerAction(root, claimed, attsField, actionNow, declared, takenNow);
      const handle = this.spawnWorker(root, state, host, id, claimed, actionNow, declared, mergedMsgs, model, session, wopts);
      // 可见窗口模式不持有 child 句柄（句柄不挂载 exit 监听），退出状态由工作进程自行上报。
      handle.onExit(({code}) => this.onWorkerExit(root, claimed, id, code));
    } catch (err) {
      // 启动失败：该进程号作废后可再次使用，派单号已 +1 的语义不变。
      WorkerSeqModel.of().releaseWorkerNo(root, id);
      FailureCascadeService.of().failDispatchAndJudge(root, claimed, `工作进程启动失败：${TextUtils.errText(err)}`, ActionLogService.of().detail);
      LedgerModel.of().recordEvent(root, "worker_launch_failed", {dispatch: claimed.id, error: TextUtils.errText(err)});
      ActionLogService.of().detail(`[监工] 启动工作进程失败：${TextUtils.errText(err)}`);
    }
    return true;
  }
}
