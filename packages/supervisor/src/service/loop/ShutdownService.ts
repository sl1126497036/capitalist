// 调度停机：清除停止标志、回收实例租约并完成进程收尾。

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
import {ReapService, killWorkerPid} from "./worker/ReapService";
import {BoardStampService} from "./board/BoardStampService";
import {EFFORT_LEVELS, LoopConfigService} from "./LoopConfigService";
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
import type {Booted} from "./BootService";

export class ShutdownService {
  private static instance: ShutdownService | null = null;

  static of(): ShutdownService {
    return (ShutdownService.instance ??= new ShutdownService());
  }

  // 退出清理：注销信号、执行清理表、释放租约、将状态置为 stopped、清除全局暂停文件。
  shutdown(boot: Booted): void {
    const {onSignal, onBeforeExit} = boot;
    const rt = boot.rt;
    const {root, opts, out, leaseTask, myLease} = rt;

    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("beforeExit", onBeforeExit);

    // 看板服务与工作进程须随监工一并释放；所有退出路径汇集到同一处清理，否则会留下占用端口的服务与进程。
    for (const f of DisposeService.of().disposeAll("shutdown")) out(Lang.of().t(`[supervisor] exit cleanup failed: ${f}`, `[监工] 退出清理失败：${f}`));

    // 退场时只释放 instance_id 匹配的租约，不改动其他实例持有的记录。
    const curLease = LeaseModel.of().readLease(opts.root, leaseTask);
    if (curLease && curLease.instance_id === myLease.instance_id) {
      LeaseModel.of().writeLease(opts.root, leaseTask, {
        ...curLease,
        status: "released",
        heartbeat_at: new Date().toISOString(),
        heartbeat_ts: Date.now() / 1000,
      });
    }

    const diskRec = SupervisorRecordModel.of().loadSupervisor(opts.root);
    if (diskRec && diskRec.status !== SUPERVISOR_STATUS.done) {
      SupervisorRecordModel.of().saveSupervisor(opts.root, {
        ...diskRec,
        status: SUPERVISOR_STATUS.stopped,
        heartbeat_at: new Date().toISOString(),
        heartbeat_ts: Date.now() / 1000,
      });
    }

    // 全局暂停文件随进程结束失效：若保留，会导致下一个进程将队列已清空的根显示为暂停中，新派单也无法启动。
    if (PauseModel.of().readPause(opts.root)?.by === "supervisor") PauseService.of().resumeAll(opts.root, "supervisor");
  }
}
