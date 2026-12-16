/**
 * 进程终止：按派单终止仍在运行的进程，单个停止与整批停止共用此处。
 */

import {LedgerModel} from "../../../model/record/LedgerModel";
import {WORKER_STATUS, WorkersModel} from "../../../model/record/WorkersModel";
import {ActionLogService} from "../actions/shared/ActionLogService";
import {WorkerTerminateService} from "../../worker/WorkerTerminateService";

export class LoopWorkerTerminateService {
  private static instance: LoopWorkerTerminateService | null = null;

  static of(): LoopWorkerTerminateService {
    return (LoopWorkerTerminateService.instance ??= new LoopWorkerTerminateService());
  }

  terminateWorkers(root: string, out: (s: string) => void): void {
    for (const w of WorkersModel.of().listWorkers(root)) {
      if (w.status !== WORKER_STATUS.running && w.status !== WORKER_STATUS.starting) continue;
      // 可见窗口属用户会话，监工退出时不关闭。
      if (w.mode === "visible") {
        ActionLogService.of().detail(`[监工] 可见窗口工作进程 ${w.id} 保留运行（pid ${w.pid}），需要时手动关闭`);
        continue;
      }
      // 先软终止再强制终止，并确认退出，避免残留进程。
      const how = WorkerTerminateService.of().killTree(w.pid);
      if (how === "unconfirmed") {
        ActionLogService.of().detail(`[监工] 工作进程 ${w.id}（pid ${w.pid}）终止后仍未确认退出，可能有残留进程`);
      }
      WorkersModel.of().saveWorker(root, {...w, status: WORKER_STATUS.exited});
      ActionLogService.of().detail(`[监工] 已停止工作进程 ${w.id}（pid ${w.pid}）`);
    }
  }

  /**
   * 停止存活工作进程（`only` 给定时只停止这些派单上的进程）。只停止进程，不修改派单：派单状态由 `pauseLiveDispatches` 统一改写，
   * 两处均改会让“运行中退回排队”的 note 与 `paused_from` 出现两种规则。
   *
   * 两处调用：暂停时每轮补充停止，启动接管时清理上次退出留下的进程。可见窗口模式不关闭；
   * 无 running/starting 进程时直接返回。
   */
  stopLiveWorkers(
    root: string,
    out: (s: string) => void,
    only?: ReadonlySet<string>,
    exempt?: ReadonlySet<string>,
  ): void {
    const live = WorkersModel.of().listWorkers(root).filter(
      (w) =>
        (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting) &&
        (!only || only.has(String(w.dispatch ?? ""))) &&
        !exempt?.has(String(w.dispatch ?? "")),
    );
    if (live.length === 0) return;
    for (const w of live) {
      if (w.mode === "visible") {
        ActionLogService.of().detail(`[监工] 暂停：可见窗口工作进程 ${w.id}（pid ${w.pid}）保留，窗口由人工管理`);
        continue;
      }
      const how = WorkerTerminateService.of().killTree(w.pid);
      WorkersModel.of().saveWorker(root, {...w, status: WORKER_STATUS.exited});
      LedgerModel.of().recordEvent(root, "worker_paused", {
        worker: w.id,
        dispatch: w.dispatch ?? "",
        pid: w.pid,
        how,
      });
      ActionLogService.of().detail(`[监工] 已暂停工作进程 ${w.id}（pid ${w.pid}）${how === "unconfirmed" ? "，终止后未确认退出，可能有残留" : ""}`);
    }
  }
}
