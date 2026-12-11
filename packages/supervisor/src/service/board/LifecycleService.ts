/**
 * 看板服务的生命周期：端口回收、启动标记与工作进程列表缓存。文件读写由 Model 处理。
 */

import {resolve} from "node:path";


import {TextUtils} from "../../kernel/util/TextUtils";
import {BoardPidModel} from "../../model/record/BoardPidModel";
import {SUPERVISOR_STATUS, SupervisorRecordModel, SupervisorRecord} from "../../model/record/SupervisorRecordModel";
import {WORKER_STATUS, WorkersModel, WorkerRecord} from "../../model/record/WorkersModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {ReapOrphansService} from "../worker/ReapOrphansService";


const WORKER_TERMINAL: ReadonlySet<string> = new Set([
  WORKER_STATUS.exited,
  WORKER_STATUS.failed,
  WORKER_STATUS.done,
]);

export class LifecycleService {
  private static instance: LifecycleService | null = null;

  static of(): LifecycleService {
    return (LifecycleService.instance ??= new LifecycleService());
  }

  // 工作进程从列表消失不代表结束；判断结束还要看终态记录或 pid 是否存活。
  workerGone(w: WorkerRecord): boolean {
    if (WORKER_TERMINAL.has(w.status)) return true;
    return w.mode !== "visible" && w.pid > 0 && !ProcessStore.of().pidAlive(w.pid);
  }

  /**
   * 监工被强制结束后，看板回收监工拉起的工作进程。
   *
   * 判据为“监工记录状态为运行中、pid 已不存在、且仍有监工拉起的工作进程在运行”。
   * 同一个 `root|pid` 只处理一次：回收可能失败，但反复重试只会重复输出大量日志。
   */
  watchOrphanSupervisors(root: string, out: (s: string) => void): () => void {
    const handled = new Set<string>();
    const tick = (): void => {
      let rec: SupervisorRecord | null = null;
      try {
        rec = SupervisorRecordModel.of().loadSupervisor(root);
      } catch {
        return;
      }
      if (!rec || rec.status !== SUPERVISOR_STATUS.running) return;
      if (!Number.isInteger(rec.pid) || rec.pid <= 0 || rec.pid === process.pid) return;
      if (ProcessStore.of().pidAlive(rec.pid)) return;
      const key = `${root}|${rec.pid}`;
      if (handled.has(key)) return;
      try {
        const live = WorkersModel.of().listWorkers(root).filter(
          (w) =>
            (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting) &&
            w.supervisor_pid === rec!.pid,
        );
        if (live.length === 0) {
          handled.add(key);
          return;
        }
        const reaped = ReapOrphansService.of().reapOrphans(root, out, {onlySupervisorPid: rec.pid});
        handled.add(key);
        out(`[看板] 监工已退出：回收 ${reaped.length} 个工作进程`);
      } catch (err) {
        out(`[看板] 回收遗留工作进程失败：${TextUtils.errText(err)}`);
      }
    };
    const timer = setInterval(tick, 5000);
    timer.unref?.();
    setTimeout(tick, 2500).unref?.();
    return () => clearInterval(timer);
  }

  /**
   * 仅当 `.capitalist/board.pid` 的 pid、端口、任务根三者均匹配时才回收占用端口的旧看板。
   *
   * 只给一次机会：发出 SIGTERM 到内核释放端口之间有间隙，发出后须等端口真正释放；
   * 回收失败就改用下一个端口，不重发信号。
   */
  async reclaimStaleBoard(root: string, port: number): Promise<boolean> {
    try {
      const rec = BoardPidModel.of().readBoardPid(root);
      if (!rec || !rec.pid || Number(rec.port) !== port) return false;
      if (rec.root && resolve(rec.root) !== resolve(root)) return false;
      if (!ProcessStore.of().signal(Number(rec.pid), "SIGTERM")) return false;
      await new Promise((r) => setTimeout(r, 500));
      return true;
    } catch {
      return false;
    }
  }

  // 登记本进程占用的端口。写入失败不影响服务：回收只是尽力而为。
  markBoardStarted(root: string, port: number): void {
    try {
      BoardPidModel.of().writeBoardPid(root, {pid: process.pid, port, root, at: new Date().toISOString()});
    } catch {
    }
  }
}
