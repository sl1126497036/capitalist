/*
 * 存活判定的取数入口：将记录、日志的修改时间与进程是否存在汇总为判定所需的事实，
 * 再交给 `WorkerLivenessRules` 给出结论。调用方无需自行 stat 日志或查 pid。
 */

import {FsCacheUtils} from "../../kernel/util/FsCacheUtils";
import {WORKER_STATUS, WorkerLiveness, WorkerRecord, WorkersModel} from "../../model/record/WorkersModel";
import {LivenessWindow, WorkerLivenessRules} from "./WorkerLivenessRules";
import {ProcessStore} from "./ProcessStore";

const TERMINAL: readonly string[] = [WORKER_STATUS.exited, WORKER_STATUS.failed, WORKER_STATUS.done];

type ProbeOpts = LivenessWindow;

export class WorkerLivenessUsecase {
  private static instance: WorkerLivenessUsecase | null = null;

  static of(): WorkerLivenessUsecase {
    return (WorkerLivenessUsecase.instance ??= new WorkerLivenessUsecase());
  }

  // 日志距最后一次写入的秒数。无法读取日志（未创建、已删除）时按无穷大处理。
  logIdleSec(log: string, nowMs = Date.now()): number {
    const st = FsCacheUtils.of().statCached(log);
    return st ? Math.max(0, (nowMs - st.mtimeMs) / 1000) : Number.POSITIVE_INFINITY;
  }

  probe(rec: WorkerRecord, opts: ProbeOpts): WorkerLiveness {
    const nowMs = opts.nowMs ?? Date.now();
    return WorkerLivenessRules.of().livenessOf(rec, {
      pidAlive: rec.pid > 0 ? ProcessStore.of().pidAlive(rec.pid) : true,
      logIdleSec: rec.log ? WorkerLivenessUsecase.of().logIdleSec(rec.log, nowMs) : Number.POSITIVE_INFINITY,
    }, opts);
  }

  // 读盘版的 {@link probe}；记录不存在时返回 null。
  probeById(root: string, id: string, opts: ProbeOpts): WorkerLiveness | null {
    const rec = WorkersModel.of().loadWorker(root, id);
    return rec ? WorkerLivenessUsecase.of().probe(rec, opts) : null;
  }

  /*
   * 判断工作进程是否仍在运行。状态为 `exited` / `failed` / `done` 时直接判定不存活，不再检查心跳与日志；
   * 其余状态按 {@link probe} 判定。
   */
  aliveById(root: string, id: string, opts: ProbeOpts): boolean {
    const rec = WorkersModel.of().loadWorker(root, id);
    if (!rec || TERMINAL.includes(rec.status)) return false;
    return WorkerLivenessUsecase.of().probe(rec, opts).alive;
  }
}
