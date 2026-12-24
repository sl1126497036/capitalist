/** 权限申请等待用户裁决期间的挂起与恢复。
 *  转用户裁决后不再登记提问，界面只显示授权确认窗口；等待与唤醒都在权限通道内完成。
 *
 *  挂起分两种情况：工作进程仍在执行时先不挂起，等工作进程结束本轮后由退出回收调用 {@link holdWaitingDispatch}；
 *  没有存活进程时当场挂起。等待期间同一任务不再派发新派单。
 */

import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import type {GuardRequest} from "../../model/guard/GuardRequestsModel";
import {WORKER_STATUS, WorkersModel} from "../../model/record/WorkersModel";
import {DispatchPatchModel} from "../../model/dispatch/DispatchPatchModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {TasksModel} from "../../model/record/TasksModel";
import {PauseService} from "../loop/PauseService";
import {GuardLifecycleService} from "./GuardLifecycleService";


// 暂停标记前缀：用户裁决后只解除本服务写入的标记，用户手动暂停不受影响。
const GUARD_PAUSE_PREFIX = "guard:";
// 挂起说明：看板直接展示这段文本作为排队原因。
const HOLD_NOTE = "该权限申请等待用户裁决；裁决后沿用原会话继续";


export class GuardHoldService {
  private static instance: GuardHoldService | null = null;

  static of(): GuardHoldService {
    return (GuardHoldService.instance ??= new GuardHoldService());
  }

  // 派单当前等待用户裁决的权限申请；同一派单有多条时以最后一条为准。已作废或所属派单终结的不算。
  escalatedForDispatch(root: string, dispatchId: string): GuardRequest | undefined {
    const id = String(dispatchId ?? "");
    if (!id) return undefined;
    const hits = GuardLifecycleService.of().activeEscalated(root).filter((r) => r.dispatch === id);
    return hits[hits.length - 1];
  }

  // 存在待用户裁决权限申请的任务号：相关任务在裁决前不再派发新派单。
  blockedTaskNos(root: string): Set<number> {
    const nos = new Set<number>();
    for (const rec of GuardLifecycleService.of().activeEscalated(root)) {
      const no = TasksModel.of().taskNoOfDispatchId(String(rec.dispatch ?? ""));
      if (no > 0) nos.add(no);
    }
    return nos;
  }

  // 转用户裁决时调用：没有存活进程的派单当场挂起；有存活进程的等工作进程结束后再挂起。
  holdEscalated(root: string, dispatchId: string, guardId: string): boolean {
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === dispatchId);
    if (!d) return false;
    if (DispatchStatusModel.of().isTerminal(String(d.status ?? ""))) return false;
    if (String(d.status ?? "") === DISPATCH_STATUS.claimed && this.workerAlive(root, dispatchId)) return false;
    return this.holdWaitingDispatch(root, dispatchId, guardId);
  }

  // 结束回合后挂起：写入暂停标记，运行中的派单保留并发名额，裁决后沿用原会话继续。
  holdWaitingDispatch(root: string, dispatchId: string, guardId: string): boolean {
    const id = String(dispatchId ?? "");
    const gid = String(guardId ?? "");
    if (!id || !gid) return false;
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id);
    if (!d || DispatchReadsModel.of().dispatchPaused(d)) return false;
    if (DispatchStatusModel.of().isTerminal(String(d.status ?? ""))) return false;
    PauseService.of().pauseDispatches(root, [id], {
      by: "supervisor",
      reason: `${GUARD_PAUSE_PREFIX}${gid}`,
      holdSlot: true,
      stopWorkers: false,
      scope: "guard",
      note: HOLD_NOTE,
    });
    LedgerModel.of().recordEvent(root, "task_held_by_guard", {guard: gid, dispatch: id});
    return true;
  }

  /**
   * 用户裁决后解除本申请造成的挂起并唤醒派单。
   * 只处理 `guard:<本申请>` 的暂停标记，用户手动暂停与调度暂停不受影响。
   * @returns 被唤醒的派单号；工作进程仍在执行时返回空数组，指令由调用方投递，进程在下一次工具校验时接收。
   */
  release(root: string, guardId: string, why: string): string[] {
    const prefix = `${GUARD_PAUSE_PREFIX}${String(guardId ?? "")}`;
    const held = DispatchReadsModel.of()
      .readDispatches(root)
      .filter((d) => String(d.paused_reason ?? "") === prefix);
    const ids: string[] = [];
    for (const d of held) {
      const id = String(d.id);
      PauseService.of().wakeDispatch(root, id, why);
      // 进程退出后重新接续的派单沿用原会话，看板不展示“启动进程”事件；排队中被暂停的派单不写该标记。
      if (d.paused_from === "running") {
        DispatchPatchModel.of().patchDispatch(root, id, {silent_start: true, resume_reason: "guard_release"});
      }
      ids.push(id);
    }
    if (ids.length > 0) LedgerModel.of().recordEvent(root, "task_released_by_guard", {guard: guardId, dispatches: ids});
    return ids;
  }

  // 派单是否仍有存活进程。
  workerAlive(root: string, dispatchId: string): boolean {
    const id = String(dispatchId ?? "");
    if (!id) return false;
    return WorkersModel.of()
      .listWorkers(root)
      .some(
        (w) =>
          String(w.dispatch ?? "") === id &&
          (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting),
      );
  }
}
