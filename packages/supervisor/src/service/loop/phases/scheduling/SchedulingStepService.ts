// 调度步进阶段：推进一轮阶段序列并记录完成状态，保证同一状态仅写入一次。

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
// 文件写锁供调度查询占用，避免派单命中已被占用的文件。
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
import {ReapService, killWorkerPid} from "../../worker/ReapService";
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
import {RetryService} from "./RetryService";
import {SlotPlanningService} from "./SlotPlanningService";
import {SchedulingThrottle} from "./SchedulingThrottle";

/** 一轮调度需要的输入。字段均位于 `TickRuntime` 及其本轮上下文中，由调用方组装后传入。 */
export interface StepInput {
  root: string;
  policy: Policy;
  host: WorkerHost;
  capacity: number;
  wopts: WorkerSpawnOpts;
  throttle: SchedulingThrottle;
  paused?: boolean;
  /** 当前全局暂停门闩；重构冻结时为空，冻结不允许单步放行。 */
  pauseGate?: PauseFile | null;
}

export class SchedulingStepService {
  private static instance: SchedulingStepService | null = null;

  /** 进程内单例。服务不持有状态，root 通过参数传入，多个任务根共用同一实例。 */
  static of(): SchedulingStepService {
    return (SchedulingStepService.instance ??= new SchedulingStepService());
  }

  // 单个调度轮次的派发与结算。paused 时仅结算，不派发新派单。
  step(input: StepInput): "continue" | "done" {
    const {root, policy, host, capacity, wopts, throttle, paused = false, pauseGate = null} = input;
    const state = TaskStateModel.of().load(root);
    if (!state) return "continue";

    /*
     * 登录态不可用时整个任务根待命：不派单、不重派。
     *
     * 无这道闸门时，每轮均会派单并失败。记录带有效期，恢复登录态后自行放行。
     */
    const down = ChannelModel.of().readChannelDown(root);
    if (down) {
      // 每轮调度均会经过此处，提示按分钟节流，避免占满日志与事件窗口。
      const last = throttle.channelNoticeAt.get(root) ?? 0;
      if (Date.now() - last > LIMITS.channelNoticeMs) {
        throttle.channelNoticeAt.set(root, Date.now());
        ActionLogService.of().detail(
          `[监工] 通道不可用（${down.reason}），已待命：不派单、不重派。` +
          "恢复登录态后 5 分钟内自动继续，或重新启动监工。",
        );
      }
      return "continue";
    }

    RetryService.of().drainSettledDirectives(root, ActionLogService.of().detail, policy);

    /*
     * 先启动已建立的派单：待裁决问题、阻塞登记与暂停只影响新建派单。
     */
    if (!paused) {
      // 失败待重派的派单先补入，再填充槽位。
      RetryService.of().requeueFailed(root, ActionLogService.of().detail);
      // 悬空追加先于 fillSlots 改回 open，同一轮可被 claim 启动。
      RetryService.of().rescueOrphanDirectives(root, ActionLogService.of().detail);
      SlotPlanningService.of().fillSlots({root, policy, state, host, capacity, wopts, throttle});
    } else if (pauseGate?.at && !pauseGate.drain) {
      // 排空式停止等待在途进程结束，不接受新的单步放行。
      // 普通全局暂停不做失败重排和悬空指令救回，只启动用户显式放行的派单。
      SlotPlanningService.of().fillSlots({
        root,
        policy,
        state,
        host,
        capacity,
        wopts,
        throttle,
        manualGateAt: pauseGate.at,
      });
    }

    // 新建派单受待裁决问题与阻塞登记影响。
    const asks = InboxService.of().openAsks(root);
    if (asks.length > 0) {
      const fresh = asks.filter((a) => {
        const at = Date.parse(String(a.at ?? ""));
        return !Number.isFinite(at) || Date.now() - at < GUARD_LIMITS.askBlockMs;
      });
      // 只有不带对象（分片、会话、进程）的问题才停整个任务根。
      const globalFresh = fresh.filter(
        (a) =>
          String(a.shard ?? "") === "" &&
          String(a.session ?? "") === "" &&
          String(a.worker ?? "") === "",
      );
      if (globalFresh.length > 0) {
        // 停派原因由每轮的状态行统一说明（describeStatusLine），此处不再逐轮重复。
        return "continue";
      }
    }

    // 阻塞登记同样只暂停新建派单，与 capitalist block 的“不重派”承诺一致。
    const blockers = Array.isArray(state.blockers) ? state.blockers.length : 0;
    if (blockers > 0) {
      // 条数与原因由状态行统一说明，此处不再逐轮重复。
      return "continue";
    }

    // 有进行中派单（claimed / open / 待裁决）就不结算；失效的 claimed 已在 reap 中结束。
    if (DispatchReadsModel.of().activeDispatches(root).length > 0) return "continue";

    /*
     * 失败待补派的链路尚未补派：在退避窗口内也视为未完成。
     * 补派发生在下一轮，若在此处判定完成，监工就此转待命，失败派单将永久滞留在队列中。
     */
    if (RetryService.of().pendingRetryChains(root).some((c) => !c.exhausted)) return "continue";

    // 队列已清空：记录一次完成时刻并转入待命，等待用户派入新派单。
    this.recordDoneOnce(root, state);
    return "done";
  }

  // 队列清空仅记录一次：以 state.done_at 为判据，已有值时不重复写入事件与日志。
  recordDoneOnce(root: string, state: TaskState): void {
    const first = TaskStateModel.of().update(root, (s) => {
      if (String(s.done_at ?? "").trim()) return false;
      s.done_at = new Date().toISOString();
      return true;
    });
    if (first !== true) return;
    LedgerModel.of().recordEvent(root, "supervisor_done", {target: state.target});
  }
}
