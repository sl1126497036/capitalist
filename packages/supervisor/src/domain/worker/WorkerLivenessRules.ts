/*
 * 工作进程的存活判定：心跳与日志任一在窗口内更新即视为存活，进程已退出则直接判为不存活。
 * 只做判断，不读盘也不查进程：`pidAlive` 与 `logIdleSec` 由调用方获取后传入。
 * 读取记录、stat 日志与查询 pid 的编排在 `WorkerLivenessUsecase`。
 */

import {LIMITS, WorkerLiveness, WorkerRecord} from "../../model/record/WorkersModel";

// 判定所需的物理事实。pid 未知（记录中缺失或非正整数）时传 true，不参与判定。
export interface LivenessFacts {
  pidAlive: boolean;
  logIdleSec: number;
}

export interface LivenessWindow {
  heartbeatSec: number;
  logStallSec?: number;
  nowMs?: number;
}

export class WorkerLivenessRules {
  private static instance: WorkerLivenessRules | null = null;

  static of(): WorkerLivenessRules {
    return (WorkerLivenessRules.instance ??= new WorkerLivenessRules());
  }

  livenessOf(rec: WorkerRecord, facts: LivenessFacts, opts: LivenessWindow): WorkerLiveness {
    const nowMs = opts.nowMs ?? Date.now();
    const heartbeatAge = Math.max(0, nowMs / 1000 - rec.heartbeat_ts);
    const heartbeatAlive = heartbeatAge <= opts.heartbeatSec;
    const logAlive = facts.logIdleSec <= (opts.logStallSec ?? LIMITS.defaultLogStallSec);
    const pidGone = Number.isInteger(rec.pid) && rec.pid > 0 && !facts.pidAlive;
    return {
      alive: !pidGone && (heartbeatAlive || logAlive),
      heartbeat_age_sec: Math.round(heartbeatAge),
      log_idle_sec: Number.isFinite(facts.logIdleSec) ? Math.round(facts.logIdleSec) : -1,
      via: pidGone ? "none" : heartbeatAlive ? "heartbeat" : logAlive ? "log" : "none",
    };
  }
}
