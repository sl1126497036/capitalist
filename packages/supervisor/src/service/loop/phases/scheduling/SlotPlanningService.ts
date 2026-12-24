// 调度槽位计算：按并发上限、锁占用与待裁决数算出本轮可填充的槽位。

import {DispatchTreeRules} from "../../../../model/rules/DispatchTreeRules";
import {LIMITS, EFFORT_LEVELS, LoopConfigService} from "../../LoopConfigService";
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
import {AskHoldService} from "../../AskHoldService";
import {GuardHoldService} from "../../../guard/GuardHoldService";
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
import {InboxModel} from "../../../../model/dispatch/InboxModel";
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
import {WorkerLaunchService} from "./WorkerLaunchService";
import {PreemptService} from "./PreemptService";
import {SchedulingThrottle} from "./SchedulingThrottle";

/** 本轮填槽的输入。字段均来自 TickRuntime 与本轮上下文，`out` 已并入模块级 detail。 */
export interface FillSlotsInput {
  root: string;
  policy: Policy;
  state: TaskState;
  host: WorkerHost;
  capacity: number;
  wopts: WorkerSpawnOpts;
  throttle: SchedulingThrottle;
  /** 全局暂停门闩时间。传入时只调度用户在该门闩下单步放行的派单。 */
  manualGateAt?: string;
}

export class SlotPlanningService {
  private static instance: SlotPlanningService | null = null;

  /** 进程内单例。服务不持有状态，root 通过参数传入，多个任务根共用同一实例。 */
  static of(): SlotPlanningService {
    return (SlotPlanningService.instance ??= new SlotPlanningService());
  }

  /**
   * 这条派单会读写的文件：从 action 抽取任务根内路径。取不到时返回空数组，不参与锁预检。
   */
  targetFilesOf(root: string, d: Dispatch): string[] {
    return [...new Set(LocalGuardRules.of().extractLocalPaths(String(d.action ?? ""), root))];
  }

  // 返回第一处写锁冲突，供“在等谁”提示。
  lockBlockOf(root: string, files: string[]): { path: string; holder: string } | null {
    for (const f of files) {
      const e = FileLockModel.of().writeHolderOf(root, f);
      if (e && e.holder) return {path: e.path, holder: e.holder};
    }
    return null;
  }

  /**
   * 已上报待裁决、仍占并发槽位的派单数。
   * 挂有未答问题的派单持续占用（进程已退出，名额仍保留）；其余派单按 `verdictHoldMs` 限时占用。
   */
  awaitingVerdict(rows: readonly Dispatch[], waitingOnUser: ReadonlySet<string> = new Set()): number {
    const now = Date.now();
    let n = 0;
    for (const d of rows) {
      if (d.status !== DISPATCH_STATUS.reported) continue;
      // 暂停派单由 `heldSlots` 单独计数；此处再计一次会导致同一派单占用两个名额。
      if (DispatchReadsModel.of().dispatchPaused(d)) continue;
      if (waitingOnUser.has(String(d.id))) {
        n += 1;
        continue;
      }
      const at = Date.parse(String((d as Dispatch & { reported_at?: string }).reported_at ?? ""));
      if (Number.isFinite(at) && now - at < GUARD_LIMITS.verdictHoldMs) n += 1;
    }
    return n;
  }

  // 挂在这条派单上的未答问题：这些派单等待的是人工裁决，而非监工。
  waitingOnUserOf(root: string): Set<string> {
    return new Set(
      InboxModel.of().openInboxAsks(root)
        .map((q) => String(q.dispatch ?? ""))
        .filter(Boolean),
    );
  }

  /**
   * 当前已占用的并发名额：运行中进程数 + 已领单但无进程记录的派单 + 待裁决派单。
   *
   * 仅统计活进程不够：领单先于写进程记录，启动中的进程、记录被归档或清空后仍在运行的进程均不在
   * 工作进程列表中，名额会被误判为空闲，从而在同一轮再次启动一条派单。已领取派单（`claimed`）但无对应
   * 活记录的派单按一个占用计算；有活记录的派单已计入活进程数，不重复计算。
   */
  occupiedSlots(root: string, rows: readonly Dispatch[]): number {
    const live = WorkersModel.of().listWorkers(root).filter(
      (w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting,
    );
    const recorded = new Set(live.map((w) => String(w.dispatch ?? "")).filter(Boolean));
    const unrecorded = rows.filter(
      (d) => d.status === DISPATCH_STATUS.claimed && !recorded.has(String(d.id)),
    ).length;
    return live.length + unrecorded + this.awaitingVerdict(rows, this.waitingOnUserOf(root)) + this.heldSlots(rows);
  }

  /**
   * 暂停但保留槽位的派单数：面板上的“暂停”会结束进程但不清除名额，恢复后立即启动，无需排队。
   * 仅统计带 `slot_held` 标记的派单，调度暂停与启动冻结的批量标记不占用槽位。
   */
  heldSlots(rows: readonly Dispatch[]): number {
    return rows.filter(
      (d) => d.slot_held === true && DispatchReadsModel.of().dispatchPaused(d),
    ).length;
  }

  /**
   * 候选：进行中、未暂停、前置已就绪，且不在让位标记中。
   *
   * 有未答问题的任务整体排除：用户正在回答这条派单，此时启动同一任务的下一个派单，
   * 答复会被视为新派单的插话（会话按活动派单派发），被提问的派单反而无法收到答复。
   * 排除逻辑不写入状态，答复关闭问题后自动恢复，无需清理。
   */
  readyOpenOf(
    allRows: Dispatch[],
    gidx: ReturnType<GroupOpsModel["groupIndexFrom"]>,
    hold: ReturnType<TakeoverModel["activeTakeover"]>,
    askHold: ReadonlySet<number> = new Set<number>(),
    chainBusy: ReadonlySet<number> = new Set<number>(),
  ): Dispatch[] {
    return allRows.filter(
      (x) =>
        x.status === DISPATCH_STATUS.open &&
        // 暂停派单不参与派发：用户意图优先于队列顺序，唤醒后才会重新进入候选。
        !DispatchReadsModel.of().dispatchPaused(x) &&
        // 同一任务有未答问题或权限申请等待用户裁决时排除，裁决后才会重新进入候选。
        !askHold.has(AskHoldService.of().taskNoOf(x.id)) &&
        // 同一任务已有进行中的派单：本任务其余派单等待其结束，任务内串行。
        !chainBusy.has(TasksModel.of().taskNoOfDispatchId(String(x.id ?? ""))) &&
        /*
         * 用户对某条派单按下“立即执行”并确认后，这条派单越过 `"*"` 屏障先运行：
         * 屏障表达的是“等其余全部结束”，而用户当前的明确要求是插到这些前置之前。
         * 具名前置与组前置仍然生效，插队不等于无视依赖。
         */
        DependencyRules.of().isReady(x, allRows, gidx, {skipBarrier: PreemptModel.of().isImmediate(x)}) &&
        !(hold.all || (Boolean(x.shard) && hold.shards.includes(String(x.shard)))),
    );
  }

  /**
   * 已有进行中派单的任务号。
   *
   * 同一任务共用一条会话和同一批文件，并行执行会同时写入上下文与产出。本处作为候选过滤，
   * 而不是放到启动入口拦截：启动返回“不启动”会终止本轮，其后的其他任务也会一并阻塞。
   */
  chainBusyTaskNos(rows: readonly Dispatch[]): Set<number> {
    const busy = new Set<number>();
    for (const x of rows) {
      const st = String(x.status ?? "");
      if (st !== DISPATCH_STATUS.claimed && st !== DISPATCH_STATUS.reported && st !== DISPATCH_STATUS.review) continue;
      const no = TasksModel.of().taskNoOfDispatchId(String(x.id ?? ""));
      if (no > 0) busy.add(no);
    }
    return busy;
  }

  /*
   * 排序由 compareQueueOrder 决定：带 promoted_at 的置顶派单优先，其次是 urgent 优先单。
   * urgent 仍受并行度与依赖约束，槽位已满时只参与队列内排序，不抢占运行中的进程。
   */
  orderedOf(open: Dispatch[]): Dispatch[] {
    return open
      .map((x, i) => ({x, i}))
      .sort((a, b) => DispatchTreeRules.of().compareQueueOrder(a.x, b.x, a.i, b.i))
      .map((r) => r.x);
  }

  /**
   * 按队列顺序跳过目标文件被写锁占用的派单，槽位优先分配给其他候选派单。
   * 同一派单被阻挡超过 LOCK_DEFER_MAX_MS 后照常派发，由工作进程自行等待锁。
   */
  pickUnblocked(root: string, ordered: Dispatch[], throttle: SchedulingThrottle): Dispatch | undefined {
    for (const cand of ordered) {
      const files = this.targetFilesOf(root, cand);
      const blocked = files.length > 0 ? this.lockBlockOf(root, files) : null;
      if (!blocked) return cand;
      const nowMs = Date.now();
      const seen = throttle.lockDeferAt.get(cand.id);
      const first = seen?.first ?? nowMs;
      throttle.lockDeferAt.set(cand.id, {first, last: nowMs});
      const waited = nowMs - first;
      if (waited >= LIMITS.lockDeferMaxMs) {
        LedgerModel.of().recordEvent(root, "dispatch_lock_timeout", {
          dispatch: cand.id,
          shard: cand.shard ?? "",
          file: blocked.path,
          holder: blocked.holder,
          waited_sec: Math.round(waited / 1000),
        });
        ActionLogService.of().detail(
          `[监工] ${cand.id} 的目标文件 ${blocked.path} 已被 ${blocked.holder} 占用 ${Math.round(waited / 1000)} 秒，` +
          "不等待：照常派发，由工作进程自行竞争文件锁（未取得锁会收到处理指引）",
        );
        return cand;
      }
      if (!seen || nowMs - seen.last >= LIMITS.lockDeferLogMs) {
        LedgerModel.of().recordEvent(root, "dispatch_deferred_lock", {
          dispatch: cand.id,
          shard: cand.shard ?? "",
          file: blocked.path,
          holder: blocked.holder,
        });
        ActionLogService.of().detail(`[监工] ${cand.id} 暂不派发：${blocked.path} 正被 ${blocked.holder} 写入，等待释放`);
      }
    }
    return undefined;
  }

  fillSlots(input: FillSlotsInput): void {
    const {root, policy, state, host, capacity, wopts, throttle, manualGateAt} = input;
    const hold = TakeoverModel.of().activeTakeover(root);
    // 未答问题与等待用户裁决的权限申请都按任务挂起，两者本轮填槽只读取一次。
    const askHold = AskHoldService.of().blockedTaskNos(root);
    for (const no of GuardHoldService.of().blockedTaskNos(root)) askHold.add(no);
    // 填槽前清理上一轮租约，避免让位标记干扰排序。
    PreemptService.of().releasePreemptLease(root, ActionLogService.of().detail);
    // 森林异常每轮仅检查一次：循环内重复检查会变成平方级开销。
    let forestChecked = false;
    for (; ;) {
      /*
       * 业务派单受 capacity 约束；诊断/修复派单多占用一个槽位（capacity + 1）。
       * 顺序仅依据记录中的 after，每轮从磁盘重算、不缓存；判定在 core 的 dependenciesSettled。
       * after 为 "*" 时等待其他所有派单进入终态。
       */
      const allRows = DispatchReadsModel.of().readDispatches(root);
      /*
       * 组索引每轮按当前记录重算一次。挂组的派单必须依赖该索引判定“整组是否做完”：缺少索引时，组号会被视为不存在的前置，按孤儿规则放行，成员仍在排队时下游就已启动。
       */
      const gidx = GroupOpsModel.of().groupIndexFrom(root, allRows);
      if (!forestChecked) {
        ForestAnomaliesService.of().reportForestAnomalies(root, allRows, ActionLogService.of().detail);
        forestChecked = true;
      }
      let open = this.readyOpenOf(allRows, gidx, hold, askHold, this.chainBusyTaskNos(allRows));
      if (manualGateAt) {
        open = open.filter((d) => PauseModel.of().releasedForGate(d, manualGateAt));
      }
      if (open.length === 0) return;
      const d = this.pickUnblocked(root, this.orderedOf(open), throttle);
      if (!d) return;

      const cap = d.role === "fix" || d.role === "diagnose" ? capacity + 1 : capacity;
      /*
       * 槽位占用按活进程数、已领单但未写入记录的派单与待裁决派单数之和计算；待裁决派单最长占用 `GUARD_LIMITS.verdictHoldMs`。
       * 每次判定均重读记录：让位会同时改派单状态与进程记录，使用本轮开头的快照会将刚让位的派单误判为仍在运行。
       */
      const taken = () => this.occupiedSlots(root, DispatchReadsModel.of().readDispatches(root));
      if (taken() >= cap) {
        if (!PreemptService.of().preemptForImmediate(root, d, ActionLogService.of().detail)) return;
      }
      if (taken() >= cap) return;
      if (!WorkerLaunchService.of().launch(root, policy, state, d, host, wopts, capacity, ActionLogService.of().detail)) break;
      throttle.lockDeferAt.delete(d.id);
    }
  }
}
