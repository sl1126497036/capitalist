/**
 * 按桶清空：停止范围内的工作进程，关闭未结束的派单，并将运行记录移入归档。
 */

import {existsSync, mkdirSync, renameSync} from "node:fs";
import {basename, join} from "node:path";


import {ArchiveService} from "../../context/ArchiveService";
import {
  archive,
  inbox as inboxLoc,
  ledger as ledgerLoc,
  rootIndex as rootIndexLoc
} from "../../../model/record/PathLayoutModel";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {AskLifecycleService} from "../../loop/AskLifecycleService";
import {GuardLifecycleService} from "../../guard/GuardLifecycleService";
import {GroupsModel} from "../../../model/record/GroupsModel";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {DispatchWriteModel} from "../../../model/dispatch/DispatchWriteModel";
import {ACTOR} from "../../../model/record/DispatchStatusModel";
import {WORKER_STATUS, WorkersModel} from "../../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {API_CODE, ApiError, DomainError, FUNCTION_CODE} from "../../../kernel/Errors";


import {RemoveScopeService} from "./RemoveScopeService";
import {TASK_BUCKETS, TASK_BUCKET_WORD, type TaskBucket} from "./ThreadsService";
import {ProcessStore} from "../../../domain/worker/ProcessStore";

export class ClearByBucketService {
  private static instance: ClearByBucketService | null = null;

  static of(): ClearByBucketService {
    return (ClearByBucketService.instance ??= new ClearByBucketService());
  }

  /**
   * 清空任务记录：任务池、派单收件箱、进程索引、分组记录四份。
   *
   * 均为任务目录下的记录，清空任务卡时一并移出。分组记录随之搬走：派单整份搬走后不可能还有成员或下游，
   * 保留只会在树上留下一个 0/0 的空节点。监工对话记录（插话记录、调度指令、事件流）
   * 不属于任务卡，由“新会话”单独处理；在此归档会使监工对话从界面上消失。
   */
  clearRuntimeLedger(root: string): { dir: string; moved: number } {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dir = archive.clear(root, stamp);
    let moved = 0;
    try {
      mkdirSync(dir, {recursive: true});
      const targets = [ledgerLoc.tasks(root), inboxLoc.dispatch(root), rootIndexLoc.worker(root), inboxLoc.groups(root)];
      for (const f of targets) {
        try {
          if (!existsSync(f)) continue;
          renameSync(f, join(dir, basename(f)));
          moved += 1;
        } catch {
        }
      }
    } catch {
    }
    GroupsModel.of().invalidateGroupsCache();

    // 任务记录清空后，状态里的“下一步”与阻塞项一并复位：两者描述的是已清理的派单。
    try {
      if (TaskStateModel.of().load(root)) {
        TaskStateModel.of().update(root, (s) =>
          Object.assign(s, {
            next_action: "",
            blockers: [],
          }),
        );
      }
    } catch {
    }
    return {dir, moved};
  }

  /**
   * 按界面筛选类别清空任务卡。
   *
   * 类别名逐个校验，无法识别的直接拒绝：回退到 `all` 会将整块记录当作本类别清除。
   * 清空范围只由所选类别的会话决定，类别外的派单与进程记录一律不动。
   */
  clearThreadsByBucket(root: string, rawBucket: unknown): Record<string, unknown> {
    const raw = String(rawBucket ?? "all");
    if (raw !== "all" && !TASK_BUCKETS.includes(raw as TaskBucket)) {
      throw new ApiError(API_CODE.bad_request, `bucket 取值非法：用 ${["all", ...TASK_BUCKETS].join(" / ")}`);
    }
    // 暂停的派单只能唤醒或关闭：归档会让派单离开待办队列，与“清空列表”不是一回事。
    if (raw === "paused") {
      throw new DomainError(FUNCTION_CODE.rule_rejected, "暂停中的派单请先唤醒或关闭，不提供按类别清空");
    }
    /*
     * 待裁决的派单正等监工结论：归档记录后监工再也定位不到该派单，裁决就落空了。
     * 处理方式是等裁决，或由用户直接取消、手动完成。
     */
    if (raw === "review") {
      throw new DomainError(FUNCTION_CODE.rule_rejected, "待裁决的派单需等监工结论，或先取消、手动完成；不支持按类别清空");
    }

    const bucket = raw as TaskBucket | "all";
    const scope = RemoveScopeService.of().removeScopeOfBucket(root, bucket);
    if (!scope.keys.length) {
      return {ok: true, bucket, keys: 0, workers: 0, dispatches: 0, effective: "所选分类没有任务卡"};
    }

    // 先停止进程再移动记录：记录一旦移走，监工将无法再定位这批进程，只能留成孤儿进程。
    const stopped = ClearByBucketService.of().stopScopeWorkers(root, scope.workers);
    const r = ArchiveService.of().archiveScope(root, {dispatchIds: scope.dispatches, workerIds: scope.workers});
    const {closed, asks, guards} = ClearByBucketService.of().settleScope(root, bucket, scope.dispatches);
    const wiped = ClearByBucketService.of().wipeRuntime(root, bucket);

    const label = bucket === "all" ? "全部" : TASK_BUCKET_WORD[bucket];
    const bits: string[] = [`已清空“${label}”${scope.keys.length} 个任务卡`];
    if (stopped > 0) bits.push(`执行中的工作进程 ${stopped} 个已先终止`);
    if (r.workers || r.dispatches) {
      bits.push(`进程记录 ${r.workers} 个、派单 ${r.dispatches} 张移进归档目录`);
    }
    if (closed > 0) bits.push(`无法移动的派单 ${closed} 张已就地结束，不再执行`);
    if (asks > 0) bits.push(`关闭待答问题 ${asks} 个`);
    if (guards > 0) bits.push(`作废待裁决权限申请 ${guards} 条`);
    if (wiped && wiped.moved > 0) bits.push(`任务记录 ${wiped.moved} 份一并归档`);

    return {
      ok: true,
      bucket,
      keys: scope.keys.length,
      workers: r.workers,
      dispatches: r.dispatches,
      stopped,
      closed,
      asks,
      guards,
      dir: r.dir,
      effective: bits.join("，"),
    };
  }

  /**
   * 终止清空范围内的执行中工作进程。
   *
   * 只发终止信号、不等确认：清空是看板上的交互动作，逐个阻塞等待会将监工的事件循环
   * 冻结数秒；进程收到 SIGTERM 后退出，`saveWorker` 已将其记成 `exited`，随后的归档将
   * 记录移走，退出回调按“派单已不在记录中”停止处理。2.5 秒后仍未退出的补发一次 SIGKILL。
   */
  private stopScopeWorkers(root: string, workerIds: readonly string[]): number {
    const want = new Set(workerIds.map(String));
    const stubborn: number[] = [];
    let stopped = 0;
    for (const w of WorkersModel.of().listWorkers(root)) {
      if (!want.has(String(w.id ?? ""))) continue;
      if (w.status !== WORKER_STATUS.running && w.status !== WORKER_STATUS.starting) continue;
      const pid = Number(w.pid ?? 0);
      const how = ClearByBucketService.of().sendTerm(pid);
      WorkersModel.of().saveWorker(root, {...w, status: WORKER_STATUS.exited});
      LedgerModel.of().recordEvent(root, "worker_cleared", {
        worker: w.id,
        dispatch: w.dispatch ?? "",
        pid,
        how,
      });
      stopped += 1;
      if (how === "term") stubborn.push(pid);
    }
    if (stubborn.length > 0) {
      const timer = setTimeout(() => {
        for (const pid of stubborn) ProcessStore.of().signal(pid, "SIGKILL");
      }, 2500);
      timer.unref?.();
    }
    return stopped;
  }

  // 发 SIGTERM；返回 `term` 表示信号已送达，`gone` 表示进程已不在或 pid 不可用。
  private sendTerm(pid: number): "term" | "gone" {
    return ProcessStore.of().signal(pid, "SIGTERM") ? "term" : "gone";
  }

  /**
   * 清空后的收尾处理：就地结束无法移动的派单，并关闭其下问题，返回两者数量。
   * 派单归档后，问题答复已无投递对象；保留问题会导致界面反复弹出。
   */
  private settleScope(root: string, bucket: TaskBucket | "all", dispatchIds: readonly string[]): {
    closed: number;
    asks: number;
    guards: number;
  } {
    const closed = ClearByBucketService.of().closeLeftovers(root, dispatchIds);
    const asks = bucket === "all"
      ? AskLifecycleService.of().closeAll(root, "看板清空：任务已清空")
      : AskLifecycleService.of().closeScope(root, dispatchIds, "看板清空：派单已移进归档");
    const guards = bucket === "all"
      ? GuardLifecycleService.of().closeAll(root, "看板清空：任务已清空")
      : GuardLifecycleService.of().closeEscalated(root, dispatchIds, "看板清空：派单已移进归档");
    return {closed, asks, guards};
  }

  /**
   * 只有清空全部任务时才整根重置任务记录；监工对话由“新会话”单独处理，此处不涉及。
   * 记录重置失败不影响已完成的清空。
   */
  private wipeRuntime(root: string, bucket: TaskBucket | "all"): { dir: string; moved: number } | null {
    if (bucket !== "all") return null;
    try {
      return ClearByBucketService.of().clearRuntimeLedger(root);
    } catch {
      return null;
    }
  }

  /**
   * 归档后仍在记录里的清空对象就地结束。
   *
   * 正常情况下相关派单已被移走，无须处理；目录被占用、锁竞争导致搬移失败时，余下的派单
   * 仍是 open / claimed，会被下一轮调度重新拉起。取消相关工作进程（`by: supervisor`）是最后一道
   * 保障：终态派单不参与派发、不重派，也不被未读插话重新打开。
   */
  private closeLeftovers(root: string, dispatchIds: readonly string[]): number {
    const want = new Set(dispatchIds.map(String));
    let closed = 0;
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      const id = String(d.id ?? "");
      if (!want.has(id)) continue;
      if (DispatchWriteModel.of().cancelDispatch(root, id, "看板清空：不再执行", ACTOR.supervisor)) closed += 1;
    }
    return closed;
  }
}
