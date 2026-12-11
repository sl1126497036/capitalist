/**
 * 孤儿工作进程守卫：连续多次检测不到监工时判为孤儿并清理。
 *
 * 只依赖 Model 的进程记录与文件锁，不引用调度或 API 层。
 */

import {appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";


import {WORKER_STATUS, WorkersModel, type WorkerRecord} from "../../model/record/WorkersModel";
import {workers as workersLoc} from "../../model/record/PathLayoutModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";


// 本文件的阈值。调参只改这里。
export const LIMITS = Object.freeze({
  // 连续多少次检测不到监工才判定为孤儿。
  missLimit: 2,
});

export class OrphanGuardGateway {
  private static instance: OrphanGuardGateway | null = null;

  static of(): OrphanGuardGateway {
    return (OrphanGuardGateway.instance ??= new OrphanGuardGateway());
  }

  /**
   * pid 是否还活着。
   *
   * 与 `core/supervisor.pidAlive` 的差别只在 `EPERM`：该错误表示进程在、只是无权限发送信号
   * （Linux 上跨用户、Windows 上受保护进程）。对自检来说进程仍在就应继续运行。
   */
  supervisorPidAlive(pid: number): boolean {
    return ProcessStore.of().pidAlivePermissive(pid);
  }

  private workerEnv(): { root: string; id: string } | null {
    const root = process.env.CAPITALIST_ROOT ?? "";
    const id = process.env.CAPITALIST_WORKER_ID ?? "";
    return root && id ? {root, id} : null;
  }

  /**
   * 漏检记账文件路径。
   *
   * 计数必须跨 hook 进程保留：每次 hook 均是新的短命进程，内存计数永远是 1，永远不会
   * 触发。worker 环境齐全时记在 `.capitalist/workers/<id>/guard.json`（per-worker 目录内，
   * 随任务根与 worker 目录一起回收）；环境不全时改用系统临时目录，按监工 pid 命名，
   * 使同一监工下的钩子共用一份计数。
   */
  private guardStatePath(supervisorPid: number): string {
    const w = OrphanGuardGateway.of().workerEnv();
    if (w) return workersLoc.guard(w.root, w.id);
    return join(tmpdir(), `capitalist-guard-${supervisorPid}.json`);
  }

  // 读已累计的漏检次数；文件缺失或损坏均按 0 处理。
  private readMisses(file: string): number {
    try {
      if (!existsSync(file)) return 0;
      const raw = JSON.parse(readFileSync(file, "utf8")) as { misses?: unknown };
      const n = Number(raw?.misses);
      return Number.isInteger(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  // worker 自己的日志文件；环境不全时返回 null（不猜路径）。
  private ownLogPath(): string | null {
    const w = OrphanGuardGateway.of().workerEnv();
    if (!w) return null;
    try {
      return WorkersModel.of().workerLogPath(w.root, w.id);
    } catch {
      return null;
    }
  }

  // 目标进程是否仍是本监工名下、可安全结束的存活进程。末尾的存活检查必须保持在最后一项。
  isOwnedLiveTarget(rec: WorkerRecord | null, target: number, supervisorPid: number): boolean {
    if (!rec) return false;
    if (rec.status !== WORKER_STATUS.running && rec.status !== WORKER_STATUS.starting) return false;
    if (target <= 0 || target === process.pid || target === supervisorPid) return false;
    return OrphanGuardGateway.of().supervisorPidAlive(target);
  }

  private exitWorker(supervisorPid: number): never {
    const w = OrphanGuardGateway.of().workerEnv();
    const rec = w ? WorkersModel.of().loadWorker(w.root, w.id) : null;
    const target = rec?.pid ?? 0;

    if (OrphanGuardGateway.of().isOwnedLiveTarget(rec, target, supervisorPid)) {
      ProcessStore.of().signal(target, "SIGTERM");
    }
    process.exit(1);
  }

  /**
   * hook 入口每次被调用时执行一次。
   *
   * 没有 `CAPITALIST_SUPERVISOR_PID`（不是监工拉起的 worker）时直接返回：守卫只针对监工拉起的进程有意义，
   * 其他来源无需检测，也避免每轮 hook 额外发起一次系统调用。
   * 本函数不抛出异常：hook 抛异常在多数宿主中表现为 hook 失败，会阻断正常会话。
   */
  guardSupervisor(): void {
    const raw = process.env.CAPITALIST_SUPERVISOR_PID;
    if (!raw) return;
    const supervisorPid = Number(raw);
    if (!Number.isInteger(supervisorPid) || supervisorPid <= 0) return;

    const state = OrphanGuardGateway.of().guardStatePath(supervisorPid);

    if (OrphanGuardGateway.of().supervisorPidAlive(supervisorPid)) {
      // 监工恢复（重启或换实例）：清零，下一次从 0 计。
      if (existsSync(state)) {
        try {
          unlinkSync(state);
        } catch {
          // 清不掉不影响放行
        }
      }
      return;
    }

    const misses = OrphanGuardGateway.of().readMisses(state) + 1;
    try {
      // per-worker 目录可能尚未建立（worker 记录晚于首次 hook 落盘），写前补齐。
      mkdirSync(dirname(state), {recursive: true});
      writeFileSync(
        state,
        JSON.stringify({misses, supervisor_pid: supervisorPid, at: new Date().toISOString()}),
      );
    } catch {
      // 计数写入失败不中断本轮判定：漏检次数跨 hook 进程累计，单次写入失败只损失一次计数，
      // 下一次 hook 通常能写回；不能因计数文件读写问题误停正常会话。
    }

    if (misses < LIMITS.missLimit) return;

    const log = OrphanGuardGateway.of().ownLogPath();
    if (log) {
      try {
        appendFileSync(
          log,
          `[capitalist-guard] ${new Date().toISOString()} 监工 pid ${supervisorPid} 连续 ${misses} 次检测不到，` +
          "判定监工已强制终止，worker 自行退出\n",
        );
      } catch {
        // 日志写不进去也要退出，否则孤儿进程会残留
      }
    }
    OrphanGuardGateway.of().exitWorker(supervisorPid);
  }
}


// 供单测直接验判据，运行期不使用。
export const __testing = {isOwnedLiveTarget: OrphanGuardGateway.of().isOwnedLiveTarget};
