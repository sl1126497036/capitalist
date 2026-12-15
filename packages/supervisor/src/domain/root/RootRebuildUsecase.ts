/** 重建任务根：将旧 `.capitalist` 归档到同级的 `.capitalist_<时间戳>`，保留目标和守卫，并恢复默认状态。
 *
 * 看板只发起请求，归档由独立拉起进程执行：目录中的锁、心跳和会话仍由当前监工写入，
 * 提前改名会使后续写入进入重建目录。实际归档和重建由 `capitalist rebuild-root` 完成，时间戳由界面在打开弹窗时生成。 */

import {API_CODE, ApiError} from "../../kernel/Errors";
import {TextUtils} from "../../kernel/util/TextUtils";
import {CAPITALIST_DIR, archivedSupervisorDir, PathsModel} from "../../model/record/PathsModel";
import {HostPaths} from "../../adapter/agent/HostPaths";
import {HostDetectGateway} from "../../adapter/agent/HostDetectGateway";
import {PolicyModel, type Policy} from "../../model/policy/PolicyModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {SupervisorRecordModel} from "../../model/record/SupervisorRecordModel";
import {TaskStateModel} from "../../model/record/TaskStateModel";
import {CmdArgsService} from "../../service/board/command/CmdArgsService";
import {WorkerProcessService, type SpawnSpec} from "../../service/worker/WorkerProcessService";
import {RootRebuildRules} from "./RootRebuildRules";


export class RootRebuildUsecase {
  private static instance: RootRebuildUsecase | null = null;

  static of(): RootRebuildUsecase {
    return (RootRebuildUsecase.instance ??= new RootRebuildUsecase());
  }

  /**
   * 处理看板发起的重建请求。
   *
   * 拉起进程前统一校验前置条件，避免监工退出并归档旧目录后才发现守卫不可读。
   */
  request(root: string, rawStamp: unknown): Record<string, unknown> {
    const stamp = CmdArgsService.of().asCommandText(rawStamp);
    if (!RootRebuildRules.of().isValidStamp(stamp)) CmdArgsService.of().rejectCommand("重建任务根需要 8 位归档时间戳");
    const spec = RootRebuildUsecase.of().launchSpec(root, stamp);
    let launcherPid = 0;
    try {
      launcherPid = WorkerProcessService.of().spawnSupervisor(spec);
    } catch (e) {
      throw new ApiError(API_CODE.internal, `重建失败：${TextUtils.errText(e)}。旧任务根未改动。`);
    }
    SupervisorRecordModel.of().requestSupervisorStop(root, "看板：用户请求重建任务根；拉起器将在旧监工退出后归档旧目录、恢复默认数据并启动新监工");
    const archive = archivedSupervisorDir(root, stamp);
    LedgerModel.of().recordEvent(root, "root_rebuild_requested", {stamp, archive, launcher: launcherPid, by: "user"});
    return {
      ok: true,
      action: "new-session",
      rebuild: true,
      stamp,
      effective: `已开始重建：旧数据将归档到 ${CAPITALIST_DIR}_${stamp}，监工退出后自动完成重建并重新启动`,
    };
  }

  /**
   * 组装重建所需的拉起参数，并校验前置条件：监工运行中、守卫可读、归档目录不存在。
   *
   * @throws 任一项不满足时抛 `bad_request`，不做任何改动。
   */
  launchSpec(root: string, stamp: string): SpawnSpec {
    const rec = SupervisorRecordModel.of().loadSupervisor(root);
    if (!rec || !Number(rec.pid)) {
      throw new ApiError(API_CODE.bad_request, "当前任务根没有运行中的监工记录，无法在线重建");
    }
    if (!RootRebuildUsecase.of().readablePolicy(root)) {
      throw new ApiError(API_CODE.bad_request, "任务根状态或守卫不可读，无法确认领域判据；请恢复相关文件后重试");
    }
    const archive = archivedSupervisorDir(root, stamp);
    if (PathsModel.of().pathExists(archive)) {
      throw new ApiError(API_CODE.bad_request, `归档目录已存在：${archive}；请等待至下一分钟后重试`);
    }
    return {
      cwd: root,
      cli: process.argv[1] ?? "",
      target: String(rec.target ?? "").trim(),
      policy: String(rec.policy ?? "").trim(),
      workers: Number(rec.max_workers),
      declaredHost: HostDetectGateway.of().hostOverrideOf() ?? "",
      oldPid: Number(rec.pid),
      rebuild: {stamp},
    };
  }

  // 先按记录中的绝对路径读取守卫；路径失效时，再按守卫名在 skill 目录中查找，取值顺序与启动时一致。
  private readablePolicy(root: string): Policy | null {
    const state = TaskStateModel.of().load(root);
    if (!state) return null;
    return (
      PolicyModel.of().loadPolicy(state.policy_path) ??
      PolicyModel.of().loadPolicy(state.policy, HostPaths.of().skillDirs(root))
    );
  }
}