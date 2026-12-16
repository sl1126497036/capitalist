// 调度抢占阶段：释放抢占租约，为立即执行派单终止占用分道的工作进程。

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
import {PreemptModel} from "../../../../model/dispatch/PreemptModel";
import {TreeRebuildService} from "../../TreeRebuildService";
import {NewDispatchModel} from "../../../../model/dispatch/NewDispatchModel";
import {GroupOpsModel} from "../../../../model/dispatch/GroupOpsModel";
import {BoardRuntimeService} from "../../board/BoardRuntimeService";
import {TickService} from "../../TickService";
import {StallService} from "../../StallService";
import type {TickRuntime} from "../Types";
import {ReapService} from "../../worker/ReapService";
import {WorkerTerminateService} from "../../../worker/WorkerTerminateService";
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

export class PreemptService {
  private static instance: PreemptService | null = null;

  /** 进程内单例。服务不持有状态，root 通过参数传入，多个任务根共用同一实例。 */
  static of(): PreemptService {
    return (PreemptService.instance ??= new PreemptService());
  }

  /**
   * 结束插队租约：清除让位标记并按 yield_rank 排回队列，不重派、不新建、不换会话。
   * 无租约但仍有让位标记时，按标记收尾并清除。
   */
  releasePreemptLease(root: string, out: (s: string) => void): void {
    const lease = PreemptModel.of().readPreemptLease(root);
    if (!lease) {
      const stale = PreemptModel.of().yieldedDispatches(root);
      const sources = [...new Set(stale.map((d) => String(d.yielded_by ?? "")).filter(Boolean))];
      for (const by of sources) {
        const restored = PreemptModel.of().releaseYielded(root, by);
        LedgerModel.of().recordEvent(root, "dispatch_preempt_released", {
          dispatch: by,
          restored: restored.map((d) => d.id),
          reason: "租约记录缺失，按让位标记收尾",
        });
        ActionLogService.of().detail(`[监工] 立即执行的派单 ${by} 的租约已丢失，按记录中的标记恢复 ${restored.length} 条让位派单`);
      }
      return;
    }
    const rows = DispatchReadsModel.of().readDispatches(root);
    if (!PreemptModel.of().leaseEnded(lease, rows)) return;

    const restored = PreemptModel.of().releaseYielded(root, lease.dispatch);
    PreemptModel.of().clearPreemptLease(root);
    LedgerModel.of().recordEvent(root, "dispatch_preempt_released", {
      dispatch: lease.dispatch,
      worker: lease.worker,
      restored: restored.map((d) => d.id),
      reason: "立即执行的派单已停止运行",
    });
    if (restored.length > 0) {
      ActionLogService.of().detail(
        `[监工] 立即执行的派单 ${lease.dispatch} 已结束，按原顺序恢复 ${restored.length} 条让位派单：` +
        restored.map((d) => d.id).join(" -> "),
      );
    }
  }

  /**
   * 抢占阶段完成插队：挂起运行中的进程以腾出并发槽位；promoteDispatch 仅写记录并排到队首。
   * 仅对 promoted_at 生效；已有租约时不抢占第二个槽位；可见窗口与已有 promoted_at 的进程不让位。
   * @returns 是否真正腾出了槽位。
   */
  preemptForImmediate(root: string, d: Dispatch, out: (s: string) => void): boolean {
    if (!PreemptModel.of().isImmediate(d)) return false;
    const lease = PreemptModel.of().readPreemptLease(root);
    if (lease) {
      if (lease.dispatch !== d.id) {
        LedgerModel.of().recordEvent(root, "dispatch_preempt_refused", {
          dispatch: d.id,
          holding: lease.dispatch,
          reason: "同一时刻只允许一个立即执行",
        });
        return false;
      }
      return false;
    }

    const rows = DispatchReadsModel.of().readDispatches(root);
    const byId = new Map(rows.map((x) => [x.id, x]));
    // 仅选择有记录且 pid 存活的进程；心跳过期但未回收的仍视为运行中。
    const live = WorkersModel.of().listWorkers(root).filter((w) => {
      if (w.status !== WORKER_STATUS.running && w.status !== WORKER_STATUS.starting) return false;
      if (w.mode === "visible") return false;
      if (!(w.pid > 0) || !ProcessStore.of().pidAlive(w.pid)) return false;
      if (String(w.dispatch ?? "") === d.id) return false;
      const own = byId.get(String(w.dispatch ?? ""));
      // 另一个立即执行的进程不让位。
      return !(own && PreemptModel.of().isImmediate(own));
    });
    if (live.length === 0) return false;

    // 选择启动时间最晚的进程让位；启动时间相同时按 id 排序，以保证结果确定。
    const victim = [...live].sort((a, b) => {
      const t = String(b.started_at ?? "").localeCompare(String(a.started_at ?? ""));
      return t !== 0 ? t : String(a.id).localeCompare(String(b.id));
    })[0] as WorkerRecord;

    // 顺序固定：先改派单记录，再改工作进程记录，最后结束进程；否则退出回调会按 failed 结束。
    const ordered = PreemptModel.of().yieldOrder(rows, d.id).map((x) => x.id);
    const changed = PreemptModel.of().markYielded(root, ordered, d.id);
    WorkersModel.of().saveWorker(root, {...victim, status: WORKER_STATUS.suspended});
    const how = WorkerTerminateService.of().killTree(victim.pid);
    // 结束进程时一并释放其写锁，避免恢复后等待永不释放的锁。
    const locks = FileLockModel.of().releaseAll(root, victim.id);

    PreemptModel.of().savePreemptLease(root, {
      dispatch: d.id,
      worker: "",
      at: new Date().toISOString(),
      yielded: ordered,
    });
    LedgerModel.of().recordEvent(root, "dispatch_preempted", {
      dispatch: d.id,
      shard: d.shard ?? "",
      victim: victim.id,
      victim_dispatch: victim.dispatch ?? "",
      victim_pid: victim.pid,
      how,
      locks,
      yielded: changed,
    });
    ActionLogService.of().detail(
      `[监工] 立即执行 ${d.id}：挂起 ${victim.id}（pid ${victim.pid}，派单 ${victim.dispatch ?? "无"}）腾出槽位，` +
      `让位 ${changed.length} 条（${changed.join("、")}）；这条派单结束后按原顺序恢复`,
    );
    return true;
  }

  // 判断同一分道是否已被存活进程占用：有分片时比较分片，无分片时比较派单 id。
  occupiesLane(w: WorkerRecord, d: Dispatch): boolean {
    if (w.status !== WORKER_STATUS.running && w.status !== WORKER_STATUS.starting) return false;
    const sameLane = d.shard ? (w.shard ?? "") === (d.shard ?? "") : w.dispatch === d.id;
    if (!sameLane) return false;
    return w.mode === "visible" || ProcessStore.of().pidAlive(w.pid);
  }
}
