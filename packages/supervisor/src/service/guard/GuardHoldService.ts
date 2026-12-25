/** 权限申请等待用户裁决期间的挂起与恢复。
 *  转用户裁决后不再登记提问，界面只显示授权确认窗口；等待与唤醒都在权限通道内完成。
 *
 *  转用户即挂起：派单上仍有存活进程时，先停止进程再写暂停标记，避免授权窗口弹出后工作进程继续提交申请；
 *  进程已自行退出时，由退出回收调用 {@link holdWaitingDispatch} 兜底挂起。等待期间同一任务不再派发新派单。
 */

import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import type {GuardRequest} from "../../model/guard/GuardRequestsModel";
import {WORKER_STATUS, WorkersModel} from "../../model/record/WorkersModel";
import {DispatchPatchModel} from "../../model/dispatch/DispatchPatchModel";
import {DispatchWriteModel} from "../../model/dispatch/DispatchWriteModel";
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

  // 转用户裁决时调用：立即挂起本派单；进程仍存活时先停止进程，不得等待进程自行结束回合。
  holdEscalated(root: string, dispatchId: string, guardId: string): boolean {
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === dispatchId);
    if (!d) return false;
    if (DispatchStatusModel.of().isTerminal(String(d.status ?? ""))) return false;
    const live = GuardHoldService.of().liveWorkers(root, dispatchId);
    /*
     * 可见窗口进程由用户管理，监工不得结束；此时不将 claimed 改为 open，避免与仍在运行的窗口进程并行，
     * 待其结束回合后由 onWorkerExit 通过退出回收挂起（与手动暂停拒绝 visible 同一口径）。
     */
    if (live.some((w) => w.mode === "visible")) return false;
    const alive = String(d.status ?? "") === DISPATCH_STATUS.claimed && live.length > 0;
    return this.holdWaitingDispatch(root, dispatchId, guardId, {stopWorkers: alive, active: alive});
  }

  /**
   * 写入权限挂起标记，活动挂起与退出回收共用此入口。
   * - 升级时进程仍存活：`active + stopWorkers`，先停止进程，再将 claimed 退回 open；
   * - 退出回收时进程已结束：仅写暂停标记，`stopWorkers` 保持 false。
   */
  holdWaitingDispatch(
    root: string,
    dispatchId: string,
    guardId: string,
    opts: {stopWorkers?: boolean; active?: boolean} = {},
  ): boolean {
    const id = String(dispatchId ?? "");
    const gid = String(guardId ?? "");
    if (!id || !gid) return false;
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id);
    if (!d || DispatchReadsModel.of().dispatchPaused(d)) return false;
    if (DispatchStatusModel.of().isTerminal(String(d.status ?? ""))) return false;
    const active = opts.active === true;
    PauseService.of().pauseDispatches(root, [id], {
      by: "supervisor",
      reason: `${GUARD_PAUSE_PREFIX}${gid}`,
      holdSlot: true,
      stopWorkers: opts.stopWorkers === true,
      scope: "guard",
      note: HOLD_NOTE,
    });
    LedgerModel.of().recordEvent(root, "task_held_by_guard", {
      guard: gid,
      dispatch: id,
      // `stopped` 表示升级时主动停止进程；缺省表示进程退出后的回收挂起，事件形状保持原样。
      ...(active ? {stopped: true} : {}),
    });
    return true;
  }

  /**
   * 用户裁决后解除本申请造成的挂起并静默唤醒派单。
   * 只处理 `guard:<本申请>` 的暂停标记，用户手动暂停与调度暂停不受影响；唤醒仅清除状态，不写入 `dispatch_wake` 事件。
   * @returns 被唤醒的派单号，供调用方投递裁决指令。
   */
  release(root: string, guardId: string, why: string): string[] {
    const prefix = `${GUARD_PAUSE_PREFIX}${String(guardId ?? "")}`;
    const held = DispatchReadsModel.of()
      .readDispatches(root)
      .filter((d) => String(d.paused_reason ?? "") === prefix);
    const ids: string[] = [];
    for (const d of held) {
      const id = String(d.id);
      // 裁决后的恢复属于内部状态迁移：仅清除挂起标记，不写入“消息唤醒”事件，避免看板出现一次调度卡片。
      DispatchWriteModel.of().wakeDispatch(root, id);
      // 进程退出后重新接续的派单沿用原会话，看板不展示“启动进程”事件；排队中被暂停的派单不写入该标记。
      if (d.paused_from === "running") {
        DispatchPatchModel.of().patchDispatch(root, id, {silent_start: true, resume_reason: "guard_release"});
      }
      ids.push(id);
    }
    if (ids.length > 0) {
      LedgerModel.of().recordEvent(root, "task_released_by_guard", {guard: guardId, dispatches: ids, by: why});
    }
    return ids;
  }

  // 派单上状态为 running/starting 的进程记录；一个派单通常只有一条。
  private liveWorkers(root: string, dispatchId: string) {
    const id = String(dispatchId ?? "");
    if (!id) return [];
    return WorkersModel.of()
      .listWorkers(root)
      .filter(
        (w) =>
          String(w.dispatch ?? "") === id &&
          (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting),
      );
  }
}
