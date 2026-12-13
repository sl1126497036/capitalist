/** 工作进程控制：中断进程与延迟回收进程树。信号与进程树回收是编排能力，不属于 Model；
 *  改派单状态仍通过 record 的写入口完成。 */

import {spawn} from "node:child_process";


import {WORKER_STATUS, WorkersModel, type WorkerRecord} from "../../model/record/WorkersModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {DispatchWriteModel} from "../../model/dispatch/DispatchWriteModel";
import {REOPEN_GRANT} from "../../domain/dispatch/ReopenRules";
import {ACTOR} from "../../model/record/DispatchStatusModel";
import {TakeoverService} from "../loop/TakeoverService";
import {WorkerProcessService} from "./WorkerProcessService";


export interface StopWorkerResult {
  id: string;
  pid: number;
  killed: boolean;
  alreadyTerminal: boolean;
  dispatch: string | null;
}


export interface StopWorkerOptions {
  requeue?: boolean;
  reason?: string;
}

export class WorkerControlService {
  private static instance: WorkerControlService | null = null;

  static of(): WorkerControlService {
    return (WorkerControlService.instance ??= new WorkerControlService());
  }

  // 延迟回收整棵进程树（不阻塞调用方）。
  reapTreeLater(pid: number, delayMs = 2500): void {
    if (!Number.isInteger(pid) || pid <= 0) return;
    const t = setTimeout(() => {
      if (process.platform !== "win32") {
        // 按组终止残留进程：工作进程以独立进程组启动，组号等于 pid；不是组长时组不存在，不会终止其他进程。
        ProcessStore.of().signalGroup(pid, "SIGKILL");
        return;
      }
      try {
        spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {windowsHide: true, stdio: "ignore"}).on("error", () => {
          // 命令不存在时忽略，由下次启动时清理孤儿进程
        });
      } catch {
        // 同上
      }
    }, delayMs);
    // 定时器不持有进程，调用方可能是短生命周期的 CLI。
    t.unref?.();
  }

  // 中断即取消：派单进入终态、进程结束、追加投递作废，整套逻辑只在 `cancelTask` 中实现一次。
  // 只有 `requeue`（用于换模型重启）例外：要求同一派单原地重新运行，而非取消。
  stopWorker(root: string, id: string, opts: StopWorkerOptions = {}): StopWorkerResult | null {
    const rec = WorkersModel.of().loadWorker(root, id);
    if (!rec) return null;

    const alreadyTerminal =
      rec.status === WORKER_STATUS.exited ||
      rec.status === WORKER_STATUS.failed ||
      rec.status === WORKER_STATUS.done;

    if (opts.requeue !== true) {
      const canceled = rec.dispatch
        ? TakeoverService.of().cancelTask(root, rec.dispatch, {
          reason: opts.reason || `被用户中断（工作进程 ${id}）`,
          by: ACTOR.user,
        })
        : null;
      if (canceled) {
        LedgerModel.of().recordEvent(root, "worker_stopped", {
          worker: id,
          pid: rec.pid,
          dispatch: canceled.dispatch,
          killed: canceled.killed,
          already_terminal: alreadyTerminal,
          source: "user",
        });
        if (canceled.killed) WorkerControlService.of().reapTreeLater(rec.pid);
        return {id, pid: rec.pid, killed: canceled.killed, alreadyTerminal, dispatch: canceled.dispatch};
      }
      // 派单已经收尾（例如恰好完成）：只结束进程，不修改派单状态。
      const killed = WorkerControlService.of().killIfAlive(rec.pid, alreadyTerminal);
      WorkersModel.of().saveWorker(root, {
        ...rec,
        status: WORKER_STATUS.exited,
        exit_code: rec.exit_code ?? (killed ? 0 : undefined),
        stop_reason: opts.reason || "已收尾派单的残留进程被中断",
      });
      LedgerModel.of().recordEvent(root, "worker_stopped", {
        worker: id,
        pid: rec.pid,
        dispatch: rec.dispatch ?? "",
        killed,
        already_terminal: alreadyTerminal,
        source: "user",
      });
      return {id, pid: rec.pid, killed, alreadyTerminal, dispatch: null};
    }

    return WorkerControlService.of().requeueWorker(root, rec, opts.reason ?? "换模型重启", alreadyTerminal);
  }

  // 原地重新运行：派单退回待派，进程记录记为 `exited`。记为 `failed` 会归入异常类并计入失败次数，看板上还会增加一条失败记录。
  private requeueWorker(
    root: string,
    rec: WorkerRecord,
    reason: string,
    alreadyTerminal: boolean,
  ): StopWorkerResult {
    const killed = WorkerControlService.of().killIfAlive(rec.pid, alreadyTerminal);
    if (killed) WorkerControlService.of().reapTreeLater(rec.pid);
    WorkersModel.of().saveWorker(root, {
      ...rec,
      status: WORKER_STATUS.exited,
      exit_code: rec.exit_code ?? -1,
      stop_reason: reason,
    });
    /*
     * 换模型重启属监工动作：派单若已被用户取消或暂停，退回队列会绕过该阻断，故按监工授权判定。
     * 被拒时进程仍按已退出记录，派单保持原状。
     */
    const d = rec.dispatch
      ? DispatchWriteModel.of().requeueDispatch(root, rec.dispatch, REOPEN_GRANT.supervisor, reason)
      : null;
    LedgerModel.of().recordEvent(root, "worker_requeued", {
      worker: rec.id,
      pid: rec.pid,
      dispatch: rec.dispatch ?? "",
      killed,
      already_terminal: alreadyTerminal,
      source: "user",
      reason,
      requeued: Boolean(d && d.ok),
      ...(d && !d.ok ? {refused: d.reason} : {}),
    });
    return {id: rec.id, pid: rec.pid, killed, alreadyTerminal, dispatch: d && d.ok ? d.dispatch.id : null};
  }

  // 进程仍在运行时发送 SIGTERM；已进入终态、pid 失效或已退出的均视为未终止。
  private killIfAlive(pid: number, alreadyTerminal: boolean): boolean {
    if (alreadyTerminal || !Number.isInteger(pid) || pid <= 0) return false;
    if (!ProcessStore.of().pidAlive(pid)) return false;
    return WorkerProcessService.of().terminatePid(pid);
  }
}
