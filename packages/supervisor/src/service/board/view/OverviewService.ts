/** 多任务根汇总：每根一行，附计数、额度与未回收进程。 */

import {ThreadBucketService} from "../thread/ThreadBucketService";
import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";
import {IdFormatUtils} from "../../../kernel/util/IdFormatUtils";
import {QuotaModel} from "../../../model/guard/QuotaModel";
import {TaskStateModel} from "../../../model/record/TaskStateModel";
import {SUPERVISOR_STATUS, SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {WORKER_STATUS, WorkersModel} from "../../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {ProcessStore} from "../../../domain/worker/ProcessStore";
import {IdMapModel} from "../../../model/record/IdMapModel";
import {BalanceService} from "../../usage/BalanceService";
import {UsageFigures} from "../../usage/UsageService";
import {StatsService, type UsageTotals} from "./StatsService";
import {SysmonService, ResourceSampleView} from "./SysmonService";
import {TaskCounts, ThreadsService} from "../thread/ThreadsService";
import {type RootOverview, ViewsService} from "./ViewsService";
import {resolve} from "node:path";


/**
 * 全局概览：将多个任务根汇总成一屏可见的总量视图。
 *
 * 依赖单根视图，不做单根之外的读盘。
 */

// 本文件的阈值。调整参数时只需修改此处。
const LIMITS = Object.freeze({
  overviewTtlMs: 2000,
});


// 本模块的可变状态。模块外不可见。
const state = {
  // 总看板 JSON 带 2 秒缓存，缓存键为任务根集合排序后拼接。
  overviewCache: new Map<string, { at: number; body: string }>(),
};


export interface BoardOverview {
  at: string;
  supervisors: { total: number; running: number; paused: number };
  processes: { total: number; alive: number; queued: number };
  tasks: TaskCounts;
  credit_used: number | null;
  credit_left: number | null;
  credit_unit: string;
  credit_at: string;
  credit_source: string;
  credit_stale: string;
  credit_unavailable_reason: string;
  usage: UsageTotals;
  // WorkingSet 之和，所有进程均未读到时为 null。
  memory_bytes: number | null;
  memory_human: string;
  // 整机内存压力百分比（0-100），与活动监视器同规则；采样不可用时为 null。
  memory_pressure_percent: number | null;
  resources: ResourceSampleView;
  unreclaimed_pids: number[];
  unreclaimed_detail: Array<{ pid: number; kind: string; id: string; at: string; why: string }>;
  // 额度是账号级的，任一监工触发额度耗尽即为整个账号不可用。
  quota: { exhausted: boolean; at: string; text: string };
  roots: Array<{
    root: string;
    target: string;
    status: RootOverview["status"];
    processes: number;
    alive: number;
    tasks: TaskCounts
  }>;
}


interface UnreclaimedProc {
  pid: number;
  kind: "监工" | "worker";
  id: string;
  at: string;
  why: string;
}


// 跨根累加器：一行一根，合计在这里就地累加。
type OverviewAcc = {
  pids: number[];
  running: number;
  paused: number;
  procTotal: number;
  procAlive: number;
  queued: number;
  figs: UsageFigures[];
  taskTotals: TaskCounts;
  rows: BoardOverview["roots"];
};

export class OverviewService {
  private static instance: OverviewService | null = null;

  static of(): OverviewService {
    return (OverviewService.instance ??= new OverviewService());
  }

  private unreclaimedOf(roots: string[]): UnreclaimedProc[] {
    const out: UnreclaimedProc[] = [];
    for (const root of roots) {
      try {
        const rec = SupervisorRecordModel.of().loadSupervisor(root);
        const pid = Number(rec?.pid ?? 0);
        if (rec && rec.status !== SUPERVISOR_STATUS.running && pid > 0 && ProcessStore.of().pidAlive(pid)) {
          out.push({
            pid,
            kind: "监工",
            id: String(rec.target ?? ""),
            at: String(rec.started_at ?? ""),
            why: `监工记录状态为 ${rec.status}，进程仍在`,
          });
        }
      } catch {
        // 单个任务根读取失败不影响其他任务根。
      }
      try {
        for (const w of WorkersModel.of().listWorkers(root)) {
          if (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting) continue;
          if (!(w.pid > 0) || !ProcessStore.of().pidAlive(w.pid)) continue;
          out.push({
            pid: w.pid,
            kind: "worker",
            id: w.id,
            at: String(w.started_at ?? ""),
            /*
             * 提示文案展示给用户：不显示进程号（`id` 字段保留原值供内部匹配），
             * 派单号经统一规则补 `#`，与界面其它位置一致。
             */
            why: `工作进程已 ${w.status}，进程仍在${w.dispatch ? `（派单 ${IdFormatUtils.of().dispatchNoLabel(String(w.dispatch))}）` : ""}`,
          });
        }
      } catch {
      }
    }
    return out;
  }

  private emptyCounts(): TaskCounts {
    return {
      total: 0,
      running: 0,
      held: 0,
      queued: 0,
      review: 0,
      paused: 0,
      failed: 0,
      done: 0,
      canceled: 0,
      accepted: 0,
      ended: 0,
    };
  }

  // 根的目标描述读不到时留空串，不影响这一行的其它字段。
  private targetOf(root: string): string {
    try {
      return String(TaskStateModel.of().load(root)?.target ?? "");
    } catch {
      return "";
    }
  }

  // 汇总单个任务根：读取失败时仅将该根标记为 stale，不影响其他任务根。
  private rootRowOf(root: string, acc: OverviewAcc): void {
    let status: RootOverview["status"] = "done";
    let procs = 0;
    let alive = 0;
    let counts: TaskCounts = OverviewService.of().emptyCounts();
    try {
      status = ViewsService.of().supervisorStateOf(root).status;
      if (status === "running") acc.running++;
      if (status === "paused") acc.paused++;
      const rec = SupervisorRecordModel.of().loadSupervisor(root);
      if (rec && status !== "done" && ProcessStore.of().pidAlive(rec.pid)) acc.pids.push(rec.pid);
      for (const w of WorkersModel.of().listWorkers(root)) {
        if (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting) {
          procs++;
          if (ProcessStore.of().pidAlive(w.pid)) {
            alive++;
            acc.pids.push(w.pid);
          }
        }
      }
      acc.queued += DispatchReadsModel.of().readDispatches(root).filter((d) => d.status === DISPATCH_STATUS.open).length;
      for (const r of StatsService.of().threadCostRows(root)) acc.figs.push(r.usage);
      counts = ThreadBucketService.of().taskCounts(root);
    } catch {
      status = "stale";
    }
    for (const k of Object.keys(acc.taskTotals) as Array<keyof TaskCounts>) acc.taskTotals[k] += counts[k];
    acc.procTotal += procs;
    acc.procAlive += alive;
    acc.rows.push({root, target: OverviewService.of().targetOf(root), status, processes: procs, alive, tasks: counts});
  }

  // 逐根汇总，合计数就地累加。
  private collectRoots(roots: string[]): OverviewAcc {
    const acc: OverviewAcc = {
      pids: [],
      running: 0,
      paused: 0,
      procTotal: 0,
      procAlive: 0,
      queued: 0,
      figs: [],
      taskTotals: OverviewService.of().emptyCounts(),
      rows: [],
    };
    for (const root of roots) OverviewService.of().rootRowOf(root, acc);
    return acc;
  }

  // 额度状态取各根里最近一次判定，只读磁盘 quota.json。
  private worstQuota(roots: string[]): BoardOverview["quota"] {
    let quota: BoardOverview["quota"] = {exhausted: false, at: "", text: ""};
    for (const root of roots) {
      const q = QuotaModel.of().readQuotaState(root);
      if (!q.exhausted) continue;
      if (!quota.exhausted || q.at > quota.at) quota = q;
    }
    return quota;
  }

  // 汇总所有监工，单个任务根读取失败仅影响该行。
  buildOverview(roots: string[]): BoardOverview {
    const acc = OverviewService.of().collectRoots(roots);
    const bytes0 = SysmonService.of().workingSetBytes(acc.pids);
    const res = SysmonService.of().resourceSample();
    // 内存规则：采样器成功时取全部 node 进程之和，采样不可用时退回记录 pid 的 WorkingSet 求和。
    const bytes = res.memory_bytes ?? bytes0;
    const unreclaimedList = OverviewService.of().unreclaimedOf(roots);
    // 额度是账号级的，取当前根的记录去找账号，避免每个根各打一次计费接口。
    const balanceRaw = BalanceService.of().balanceView(roots[0] ?? "");
    // 余额照计费接口数值显示，不因模型通道 429 就作废。
    const balance = balanceRaw;
    const tokens = StatsService.of().tokenTotals(acc.figs);
    return {
      at: new Date().toISOString(),
      supervisors: {total: roots.length, running: acc.running, paused: acc.paused},
      processes: {total: acc.procTotal, alive: acc.procAlive, queued: acc.queued},
      tasks: acc.taskTotals,
      credit_used: balance.credit_used,
      credit_left: balance.credit,
      credit_unit: balance.credit_unit,
      credit_at: balance.at,
      credit_source: balance.source,
      credit_stale: balance.stale,
      credit_unavailable_reason: balance.reason,
      usage: StatsService.of().usageTotalsOf(tokens, balance.credit_unit),
      memory_bytes: bytes,
      memory_human: SysmonService.of().humanBytes(bytes),
      memory_pressure_percent: res.memory_pressure_percent,
      resources: res,
      unreclaimed_pids: unreclaimedList.slice(0, 50).map((x) => x.pid),
      unreclaimed_detail: unreclaimedList.slice(0, 20),
      quota: OverviewService.of().worstQuota(roots),
      roots: acc.rows,
    };
  }

  overviewJson(roots: string[], fresh = false): string {
    const key = roots.map((r) => resolve(r)).sort().join("|");
    const now = Date.now();
    if (!fresh) {
      const hit = state.overviewCache.get(key);
      if (hit && now - hit.at < LIMITS.overviewTtlMs) return hit.body;
    }
    const body = JSON.stringify(OverviewService.of().buildOverview(roots));
    if (state.overviewCache.size > 16) state.overviewCache.clear();
    state.overviewCache.set(key, {at: now, body});
    return body;
  }
}
