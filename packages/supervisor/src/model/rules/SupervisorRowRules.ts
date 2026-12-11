/** 监工行的显示判定：将心跳记录、进程存活与超时阈值折算成供人阅读的三态。 */

import {SUPERVISOR_STATUS, SupervisorRecordModel} from "../record/SupervisorRecordModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";

// 监工显示三态。
export type SupervisorDisplay = "online" | "timeout" | "stopped";

// 监工显示信息。
export interface SupervisorDisplayInfo {
  state: SupervisorDisplay;
  pid: number;
  // 供人阅读的原因，直接写入 `capitalist status` / `capitalist workers` 的输出
  detail: string;
  // 距上次心跳的秒数；无记录时为 -1
  heartbeat_age_sec: number;
}

export class SupervisorRowRules {
  private static instance: SupervisorRowRules | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): SupervisorRowRules {
    return (SupervisorRowRules.instance ??= new SupervisorRowRules());
  }

  // 三态的中文标签，集中一处避免重复定义。
  static readonly LABELS: Record<SupervisorDisplay, string> = {
    online: "在线",
    timeout: "心跳超时",
    stopped: "已停",
  };

  /**
   * 判定监工的显示状态。
   * @returns 显示状态与依据。无监工记录时 `state` 为 `stopped`、`pid` 为 0、
   *   `heartbeat_age_sec` 为 -1。
   */
  displayState(root: string): SupervisorDisplayInfo {
    const rec = SupervisorRecordModel.of().loadSupervisor(root);
    if (!rec) {
      return {state: "stopped", pid: 0, detail: "无监工记录（从未启动或已被归档）", heartbeat_age_sec: -1};
    }
    const age = Math.max(0, Math.round(Date.now() / 1000 - rec.heartbeat_ts));
    if (rec.status !== SUPERVISOR_STATUS.running) {
      return {
        state: "stopped",
        pid: rec.pid,
        detail: `status=${rec.status}${rec.note ? `（${rec.note}）` : ""}`,
        heartbeat_age_sec: age,
      };
    }
    if (!ProcessStore.of().pidAlive(rec.pid)) {
      return {
        state: "stopped",
        pid: rec.pid,
        detail: `进程已退出（进程号 ${rec.pid}），心跳 ${age}s 未更新`,
        heartbeat_age_sec: age,
      };
    }
    // 运行中、进程仍在、但心跳已超时：归为“心跳超时”而非“已停”。进程还在，
    // 按已停处理会误导使用者以为可以安全重启。
    if (age > SupervisorRecordModel.of().supervisorStaleSec(rec)) {
      return {
        state: "timeout",
        pid: rec.pid,
        detail: `进程仍在（进程号 ${rec.pid}），心跳 ${age}s 未更新`,
        heartbeat_age_sec: age,
      };
    }
    return {state: "online", pid: rec.pid, detail: `心跳 ${age}s 前更新`, heartbeat_age_sec: age};
  }
}
