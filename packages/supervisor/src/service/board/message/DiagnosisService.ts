/**
 * 看板诊断：按“无任务根、监工未启动、监工已停、上一个工作进程的退出原因、阻塞、
 * 不自动拉起、运行中或空闲”的顺序给出第一条成立的状态说明。
 *
 * 只读快照字段与日志尾部，不写记录；诊断文案面向看板顶部，不参与调度判定。
 */

import {LogChunkService} from "./LogChunkService";
import {WORKER_STATUS} from "../../../model/record/WorkersModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {MessageSnapshotService, type BoardDispatch, type BoardWorker} from "./MessageSnapshotService";
import {MessageLogsService} from "./MessageLogsService";


export interface BoardDiagnosis {
  level: "ok" | "warn" | "bad";
  title: string;
  detail: string;
  fix: string;
}


export interface DiagnoseInput {
  hasState: boolean;
  supervisor: ReturnType<SupervisorRecordModel["loadSupervisor"]>;
  alive: boolean;
  workers: BoardWorker[];
  dispatches: BoardDispatch[];
  blockers: number;
  // 阻塞原因，与终端状态行同源；只用于写明阻塞原因。
  blockerReasons?: string[];
  hasActive: boolean;
  lastLogTail: string;
}

export class DiagnosisService {
  private static instance: DiagnosisService | null = null;

  static of(): DiagnosisService {
    return (DiagnosisService.instance ??= new DiagnosisService());
  }

  private noStateDiag(): BoardDiagnosis {
    return {
      level: "bad",
      title: "当前目录无任务根",
      detail: "看板读不到 .capitalist/runtime/state.json。",
      fix: 'capitalist start "<目标>" --policy <守卫名>',
    };
  }

  private notStartedDiag(): BoardDiagnosis {
    return {
      level: "warn",
      title: "监工从未启动",
      detail: "只有任务根，无 supervisor.json。无进程在派单。",
      fix: "capitalist supervise --no-spawn（另一会话领单）或直接 capitalist supervise",
    };
  }

  private stoppedDiag(i: DiagnoseInput, last: BoardWorker | undefined): BoardDiagnosis {
    return {
      level: "warn",
      title: "监工已停",
      detail:
        `最后一次心跳 ${MessageSnapshotService.of().ageSec(i.supervisor?.heartbeat_ts)} 秒前，进程已不运行。` +
        (last ? ` 最近的工作进程 ${last.id} 为 ${last.status}；重启监工后相同状态会再次出现。` : ""),
      fix: "capitalist supervise --force 重新接管（将清除熔断计数）",
    };
  }

  // 最后一个工作进程以失败或退出结束：按日志尾部判定认证、会话、零输出三类常见失败。
  private lastWorkerDiag(i: DiagnoseInput, last: BoardWorker): BoardDiagnosis {
    const log = i.lastLogTail;
    const logLines = log.split("\n");
    const body = LogChunkService.of().meaningfulLines(logLines).join("\n").trim();

    if (/Authentication required|not logged in|unauthorized/i.test(log)) {
      return {
        level: "bad",
        title: "工作进程缺认证",
        detail: `工作进程 ${last.id} 因缺少登录态退出。`,
        fix: "在宿主 CLI 里登录后再派单。",
      };
    }
    if (/session ended/i.test(log)) {
      return {
        level: "bad",
        title: "宿主会话建立后立即结束",
        detail: `工作进程 ${last.id}（${last.host}）建立会话后立即结束，通常是对应宿主无可用模型或凭据。`,
        fix: "先在同机用对应宿主的非交互入口执行一次验证，确认能独立完成一轮",
      };
    }
    if (body === "") {
      return {
        level: "bad",
        title: "工作进程零输出退出",
        detail: `工作进程 ${last.id}（${last.host}）只写了启动日志就结束，未报错也未回答。`,
        fix: "手动执行一次对应宿主的 -p 入口并设置超时，确认是认证、模型名还是端口占用",
      };
    }
    return {
      level: "warn",
      title: `最近一个工作进程状态为 ${last.status}`,
      detail: `${last.id}（${last.host}）退出，退出码 ${last.note || "未知"}。`,
      fix: "展开对应工作进程的日志，查看最后几十行",
    };
  }

  // 阻塞清单：与终端状态行同规则，同类合并计数，写明条数与阻塞原因。
  private blockedDiag(i: DiagnoseInput): BoardDiagnosis {
    const counts = new Map<string, number>();
    for (const x of i.blockerReasons ?? []) {
      const key = String(x ?? "").trim() || "未写原因";
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const items = [...counts.entries()]
      .slice(0, 2)
      .map(([reason, n]) => `${reason} ${n} 条`)
      .join("、");
    return {
      level: "warn",
      title: `${i.blockers} 条阻塞未解除，监工暂不派发新的派单`,
      detail: items || "工作进程登记了阻塞，未写原因。",
      fix: "capitalist unblock --all 解除全部，或按类型逐条解除",
    };
  }

  private noSpawnDiag(): BoardDiagnosis {
    return {
      level: "warn",
      title: "监工不自动启动工作进程",
      detail: "以 --no-spawn 运行：只派单，由另一个会话执行 capitalist next 接收。",
      fix: "另开一个会话执行 capitalist next，完成后执行 capitalist report <派单id> done",
    };
  }

  private runningDiag(i: DiagnoseInput, liveCount: number): BoardDiagnosis {
    return {
      level: "ok",
      title: `${liveCount} 个工作进程运行中`,
      detail: `宿主 ${i.supervisor?.worker_host}，最多 ${i.supervisor?.max_workers} 个工作进程。`,
      fix: "",
    };
  }

  private idleDiag(i: DiagnoseInput): BoardDiagnosis {
    return {
      level: "ok",
      title: "监工在线，当前空闲",
      detail: i.hasActive ? "有一个派单进行中，等待工作进程领取。" : "等待下一次派单。",
      fix: "",
    };
  }

  // 诊断按固定顺序逐条判定：无任务根、监工未启动、监工已停、上一个进程的退出原因、阻塞、不自动拉起、运行中或空闲。
  diagnose(i: DiagnoseInput): BoardDiagnosis {
    const live = i.workers.filter((w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting);
    const last = i.workers[i.workers.length - 1];
    if (!i.hasState) return DiagnosisService.of().noStateDiag();
    if (!i.supervisor) return DiagnosisService.of().notStartedDiag();
    if (!i.alive) return DiagnosisService.of().stoppedDiag(i, last);
    if (last && (last.status === WORKER_STATUS.failed || last.status === WORKER_STATUS.exited)) {
      return DiagnosisService.of().lastWorkerDiag(i, last);
    }
    if (i.blockers > 0) return DiagnosisService.of().blockedDiag(i);
    if (i.supervisor.max_workers === 0) return DiagnosisService.of().noSpawnDiag();
    if (live.length > 0) return DiagnosisService.of().runningDiag(i, live.length);
    return DiagnosisService.of().idleDiag(i);
  }
}
