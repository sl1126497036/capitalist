// 调度自检钩子：暴露受控的阶段入口供测试驱动，不参与正常运行。

import {RetryLadderService} from "./schedule/RetryLadderService";
import {AnswerService} from "./AnswerService";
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
// 文件写锁供调度查询占用，避免派单命中占用中的文件。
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
import type {TickRuntime} from "./phases/Types";
import {ReapService} from "./worker/ReapService";
import {WorkerTerminateService} from "../worker/WorkerTerminateService";
import {BoardStampService} from "./board/BoardStampService";
import {EFFORT_LEVELS, LoopConfigService, LIMITS} from "./LoopConfigService";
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
import {ActionLogService} from "./actions/shared/ActionLogService";
import {LoopIdsService} from "./actions/shared/LoopIdsService";
import {DispatchMetaService} from "./actions/shared/DispatchMetaService";
import {RetryStatsService} from "./actions/shared/RetryStatsService";
import {SlotPlanningService} from "./phases/scheduling/SlotPlanningService";
import {RetryService} from "./phases/scheduling/RetryService";
import {PreemptService} from "./phases/scheduling/PreemptService";
import {WorkerLaunchService} from "./phases/scheduling/WorkerLaunchService";
import {SchedulingStepService, type StepInput} from "./phases/scheduling/SchedulingStepService";

// 测试用：不建根、不起循环，只运行单步。
// 服务是单例，方法以平铺方式导出时必须 bind，否则 this 丢失。
const preemptService = PreemptService.of();
const retryService = RetryService.of();
const slotPlanning = SlotPlanningService.of();
const workerLaunch = WorkerLaunchService.of();
const failureCascade = FailureCascadeService.of();
const recoverPhase = RecoverPhase.of();
const tickMetaPhase = TickMetaPhase.of();
const directivesPhase = DirectivesPhase.of();
const __testing = {
  step: (input: StepInput) => SchedulingStepService.of().step(input),
  reap: ReapService.of().reap.bind(ReapService.of()),
  ensureRoot: RootService.of().ensureRoot.bind(RootService.of()),
  launch: workerLaunch.launch.bind(workerLaunch),
  handleModelFallback: recoverPhase.handleModelFallback.bind(recoverPhase),
  shardRetry: RetryStatsService.of().shardRetry.bind(RetryStatsService.of()),
  retryDelayMs: retryService.retryDelayMs.bind(retryService),
  retryDelaysMs: RetryLadderService.of().retryDelaysMs.bind(RetryLadderService.of()),
  summarizeRun: SummaryService.of().summarizeRun.bind(SummaryService.of()),
  killWorkerPid: WorkerTerminateService.of().killTree.bind(WorkerTerminateService.of()),
  pauseRun: tickMetaPhase.pauseRun.bind(tickMetaPhase),
  killJudgedWorker: ReapService.of().killJudgedWorker.bind(ReapService.of()),
  pausePath: PauseModel.of().pausePath.bind(PauseModel.of()),
  readPause: PauseModel.of().readPause.bind(PauseModel.of()),
  applySupervisorDirectives: directivesPhase.applySupervisorDirectives.bind(directivesPhase),
  reportForestAnomalies: ForestAnomaliesService.of().reportForestAnomalies.bind(ForestAnomaliesService.of()),
  cascadeFailure: failureCascade.cascadeFailure.bind(failureCascade),
  diagnoseFailure: failureCascade.diagnoseFailure.bind(failureCascade),
  failDispatchAndJudge: failureCascade.failDispatchAndJudge.bind(failureCascade),
  workerExitReason: failureCascade.workerExitReason.bind(failureCascade),
  redispatchLimit: FailureCascadeService.LIMITS.redispatchLimit,
  requeueFailed: retryService.requeueFailed.bind(retryService),
  rescueOrphanDirectives: retryService.rescueOrphanDirectives.bind(retryService),
  reopenSettledDispatch: ReopenDispatchService.of().reopenSettledDispatch.bind(ReopenDispatchService.of()),
  writePauseFile: PauseFileService.of().writePauseFile.bind(PauseFileService.of()),
  clearPauseFile: PauseFileService.of().clearPauseFile.bind(PauseFileService.of()),
  fillSlots: slotPlanning.fillSlots.bind(slotPlanning),
  preemptForImmediate: preemptService.preemptForImmediate.bind(preemptService),
  releasePreemptLease: preemptService.releasePreemptLease.bind(preemptService),
  concurrencyLabel: BoardStampService.of().concurrencyLabel.bind(BoardStampService.of()),
  workProgress: StallService.of().workProgress.bind(StallService.of()),
  forceFinishHung: StallService.of().forceFinishHung.bind(StallService.of()),
  warnIgnoredInbox: InboxService.of().warnIgnoredInbox.bind(InboxService.of()),
  withCopyStandard: CopyStandardService.of().withCopyStandard.bind(CopyStandardService.of()),
  stallTicks: LIMITS.stallTicks,
  defaultWorkers: LIMITS.defaultWorkers,
  // 私有谓词：只供单测直接验证边界取值。
  occupiesLane: preemptService.occupiesLane.bind(preemptService),
  isHeldUnsettled: LoopQueriesService.of().isHeldUnsettled.bind(LoopQueriesService.of()),
  needsFreeze: LoopQueriesService.of().needsFreeze.bind(LoopQueriesService.of()),
  chainHasOutcomeOrLive: LoopQueriesService.of().chainHasOutcomeOrLive.bind(LoopQueriesService.of()),
  retryAcceptOf: retryService.retryAcceptOf.bind(retryService),
  occupiedSlots: slotPlanning.occupiedSlots.bind(slotPlanning),
};

export {__testing, PauseModel};
