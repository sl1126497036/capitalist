/**
 * 监工被强杀后需要结束监工拉起的工作进程。强杀不执行信号处理器，进程内定时器同时消失，因此由独立进程监视监工 pid。
 * `taskkill /F` 不写状态文件，pid 消失是唯一判据。
 */

import {spawn} from "node:child_process";
import {appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync} from "node:fs";
import {TextUtils} from "../../kernel/util/TextUtils";


import {runtime as runtimeLoc} from "../../model/record/PathLayoutModel";
import {PathsModel} from "../../model/record/PathsModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {ReapOrphansService} from "./ReapOrphansService";


// 本文件的阈值。调整参数只需修改此处。
const LIMITS = Object.freeze({
  // 轮询间隔 2 秒；连续两次检测不到监工才触发回收，强杀后最多 4 秒完成回收。
  tickMs: 2000,
  // 连续检测不到监工的次数阈值；单次未命中可能只是 pid 尚未释放，延迟判定避免误判。
  missLimit: 2,
});


// 落在 `.capitalist/guard.json` 的记录，保证同一任务根只有一个监视进程。
export interface GuardRecord {
  pid: number;
  // 被监视的监工 pid；监工重启后随之更新。
  supervisor_pid: number;
  root: string;
  started_at: string;
}

export class WorkerGuardService {
  private static instance: WorkerGuardService | null = null;

  static of(): WorkerGuardService {
    return (WorkerGuardService.instance ??= new WorkerGuardService());
  }

  guardPath(root: string): string {
    return runtimeLoc.guard(root);
  }

  // 监视进程单独写 `guard.log`，不依赖监工的 `supervisor.log`。
  private guardLog(root: string): string {
    return runtimeLoc.guardLog(root);
  }

  readGuard(root: string): GuardRecord | null {
    try {
      const p = WorkerGuardService.of().guardPath(root);
      if (!existsSync(p)) return null;
      const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<GuardRecord>;
      const pid = Number(raw?.pid);
      const supervisorPid = Number(raw?.supervisor_pid);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return {
        pid,
        supervisor_pid: Number.isInteger(supervisorPid) ? supervisorPid : 0,
        root: String(raw?.root ?? root),
        started_at: String(raw?.started_at ?? ""),
      };
    } catch {
      return null;
    }
  }

  private writeGuard(root: string, rec: GuardRecord): void {
    try {
      writeFileSync(WorkerGuardService.of().guardPath(root), JSON.stringify(rec, null, 2), "utf8");
    } catch {
      // 写入失败只会导致下次重复启动，不影响回收。
    }
  }

  private clearGuard(root: string, pid: number): void {
    const cur = WorkerGuardService.of().readGuard(root);
    if (cur && cur.pid !== pid) return; // 记录属于新实例，不删除
    try {
      unlinkSync(WorkerGuardService.of().guardPath(root));
    } catch {
      // 文件已不存在
    }
  }

  /**
   * 幂等启动监视进程。已有实例监视本进程时不处理；监视其他监工时先结束再启动，避免同一任务根出现两个实例。
   * `process.argv[1]` 为空时返回 0，调用方据此记录启动失败。
   */
  ensureGuard(root: string): { pid: number; spawned: boolean } {
    const cur = WorkerGuardService.of().readGuard(root);

    if (cur && cur.supervisor_pid === process.pid && ProcessStore.of().pidAlive(cur.pid)) {
      return {pid: cur.pid, spawned: false};
    }
    if (cur && ProcessStore.of().pidAlive(cur.pid)) ProcessStore.of().signal(cur.pid, "SIGTERM");

    const entry = process.argv[1];
    if (!entry) return {pid: 0, spawned: false};

    let pid = 0;
    try {
      const child = spawn(process.execPath, [entry, "guard", root, String(process.pid)], {
        cwd: root,
        // 脱离监工会话，监工被强杀时监视进程仍存活。
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      pid = child.pid ?? 0;
    } catch {
      return {pid: 0, spawned: false};
    }

    if (pid > 0) {
      WorkerGuardService.of().writeGuard(root, {
        pid,
        supervisor_pid: process.pid,
        root,
        started_at: new Date().toISOString(),
      });
    }
    return {pid, spawned: pid > 0};
  }

  /**
   * 监工正常退出时结束监视进程。此时工作进程已由 `terminateWorkers` 结束，先撤掉监视进程可避免监视进程延迟触发重复回收。
   * 仅结束 `supervisor_pid` 为本进程的实例；pid 不匹配说明已由新一轮监工启动。
   */
  stopGuard(root: string, supervisorPid: number): void {
    const cur = WorkerGuardService.of().readGuard(root);
    if (!cur) return;
    if (cur.supervisor_pid !== supervisorPid) return;
    if (ProcessStore.of().pidAlive(cur.pid)) ProcessStore.of().signal(cur.pid, "SIGTERM");
    WorkerGuardService.of().clearGuard(root, cur.pid);
  }

  /**
   * 监视进程主体，常驻至监工消失并完成回收，或收到 SIGTERM。
   * 不改工作进程的 `visible` 模式，也不处理 pid 不匹配的记录；判定在 `reapOrphans`，本模块只决定时机。
   */
  runGuard(root: string, supervisorPid: number): void {
    const logFile = WorkerGuardService.of().guardLog(root);
    const log = (s: string): void => {
      try {
        appendFileSync(logFile, s.endsWith("\n") ? s : `${s}\n`);
      } catch {
        // 日志写入失败不中断监视。
      }
    };

    let miss = 0;
    let done = false;

    const stop = (): void => {
      if (done) return;
      done = true;
      clearInterval(timer);
      WorkerGuardService.of().clearGuard(root, process.pid);
    };

    // 监工正常退出时自行回收工作进程；收到 SIGTERM 时直接退出，避免重复。
    process.once("SIGTERM", () => {
      stop();
      process.exit(0);
    });
    process.once("SIGINT", () => {
      stop();
      process.exit(0);
    });

    const timer = setInterval(() => {
      /*
       * 任务根被删除时静默退出。
       *
       * 继续写日志会重建目录；用户删除目录后看到目录再次出现，会误以为进程未停止。
       */
      if (!existsSync(PathsModel.of().supervisorDir(root))) {
        stop();
        process.exit(0);
      }
      if (ProcessStore.of().pidAlive(supervisorPid)) {
        miss = 0;
        return;
      }
      miss += 1;
      if (miss < LIMITS.missLimit) return;

      done = true;
      clearInterval(timer);
      log(`[guard] ${new Date().toISOString()} 监工 pid ${supervisorPid} 连续 ${miss} 次检测不到，开始回收监工拉起的工作进程`);

      try {
        const reaped = ReapOrphansService.of().reapOrphans(root, log, {onlySupervisorPid: supervisorPid});
        log(
          reaped.length > 0
            ? `[guard] 已回收 ${reaped.length} 个工作进程：${reaped.map((r) => r.id).join("、")}`
            : "[guard] 无需回收的工作进程",
        );
      } catch (err) {
        log(`[guard] 回收工作进程失败：${TextUtils.errText(err)}`);
      }

      WorkerGuardService.of().clearGuard(root, process.pid);
      process.exit(0);
    }, LIMITS.tickMs);
  }
}
