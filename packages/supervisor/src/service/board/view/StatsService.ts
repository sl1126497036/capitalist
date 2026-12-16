/** 会话成本与用量统计：按日志大小、运行时长与用量记录计算行成本与总量。 */

import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {closeSync, openSync, readSync} from "node:fs";


import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";
import {FsCacheUtils} from "../../../kernel/util/FsCacheUtils";
import {Limits} from "../../../model/guard/Limits";
import {WindowConfigService} from "../../context/WindowConfigService";
import {WORKER_STATUS, WorkerRecord} from "../../../model/record/WorkersModel";
import type {Dispatch} from "../../../model/record/DispatchReadsModel";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {CreditLedgerService} from "../../usage/CreditLedgerService";
import {UsageService, type UsageFigures} from "../../usage/UsageService";
import {SourcesService} from "../message/SourcesService";


// 本文件的阈值。调整参数时只需修改此处。
export const LIMITS = Object.freeze({
  launchProbeBytes: 4096,
  logStatsCacheMax: 512,
  costRowCacheMax: 1024,
  metricsCostRowsMax: 20,
});


// 本模块的可变状态。模块外不可见。
const state = {
  logStatsCache: new Map<string, { key: string; size: number; banner: number }>(),
  costRowCache: new Map<string, { fp: string; row: ThreadCostRow }>(),
};


export interface ThreadCost {
  output_bytes: number;
  duration_sec: number;
  spawn_count: number;
}


export interface ThreadCostRow extends ThreadCost {
  id: string;
  shard: string;
  usage: UsageFigures;
}


/**
 * 视图层用量合计。
 *
 * 字段名与外发格式（监工状态、指标、全局概览三处接口共用）。各处各自编写一份
 * interface 与 9 行字段映射，改一处必然漂移，因此集中到本模块。
 */
export interface UsageTotals {
  total_input_tokens: number | null;
  total_output_tokens: number | null;
  total_tokens: number | null;
  total_cache_read_tokens: number | null;
  reported_runs: number;
  unreported_runs: number;
  billing_unit: string;
  total_credit: number | null;
  credit_unit: string;
}

export class StatsService {
  private static instance: StatsService | null = null;

  static of(): StatsService {
    return (StatsService.instance ??= new StatsService());
  }

  launchBannerBytes(file: string): number {
    try {
      if (!FsCacheUtils.of().statCached(file)) return 0;
      const buf = Buffer.alloc(LIMITS.launchProbeBytes);
      const handle = openSync(file, "r");
      let read = 0;
      try {
        read = readSync(handle, buf, 0, buf.length, 0);
      } finally {
        closeSync(handle);
      }
      let bytes = 0;
      for (const line of buf.subarray(0, read).toString("utf8").split("\n")) {
        if (!line.startsWith("[launch")) break;
        bytes += Buffer.byteLength(line, "utf8") + 1;
      }
      return bytes;
    } catch {
      return 0;
    }
  }

  // 当前会话已启动的次数：按会话键归并，与其他地方识别会话的规则一致。
  spawnCountFor(laneKey: string, dispatches: readonly Dispatch[]): number {
    return dispatches.filter((d) => DirectiveRefRules.of().laneKeyOf(d) === laneKey).length;
  }

  logStats(file: string): { size: number; banner: number } {
    try {
      // 一轮请求里每条日志会被预览、成本、头像各查一次，stat 走缓存。
      const st = FsCacheUtils.of().statCached(file);
      if (!st) return {size: 0, banner: 0};
      const key = `${st.mtimeMs}:${st.size}`;
      const hit = state.logStatsCache.get(file);
      if (hit && hit.key === key) return hit;
      const v = {key, size: st.size, banner: StatsService.of().launchBannerBytes(file)};
      if (state.logStatsCache.size >= LIMITS.logStatsCacheMax) state.logStatsCache.clear();
      state.logStatsCache.set(file, v);
      return v;
    } catch {
      return {size: 0, banner: 0};
    }
  }

  workerCost(w: WorkerRecord, dispatches: Dispatch[], nowSec = Date.now() / 1000): ThreadCost {
    const start = SourcesService.of().atTs(w.started_at);
    const d = w.dispatch ? dispatches.find((x) => x.id === w.dispatch) : undefined;
    const doneTs = d?.done_at ? SourcesService.of().atTs(d.done_at) : 0;
    const live = w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting;
    const end = doneTs > 0 ? doneTs : live ? nowSec : Math.max(w.heartbeat_ts, 0);
    const stats = StatsService.of().logStats(w.log);
    return {
      output_bytes: Math.max(0, stats.size - stats.banner),
      duration_sec: start > 0 && end > start ? Math.round(end - start) : 0,
      spawn_count: StatsService.of().spawnCountFor(DirectiveRefRules.of().laneKeyOf(d ?? {
        shard: w.shard ?? "",
        id: w.dispatch
      }), dispatches),
    };
  }

  threadCostRows(root: string): ThreadCostRow[] {
    return StatsService.of().costRowsWith(SourcesService.of().listWorkersBoard(root), SourcesService.of().readDispatchesBoard(root), root);
  }

  costRowOf(w: WorkerRecord, dispatches: Dispatch[], nowSec = Date.now() / 1000, root = ""): ThreadCostRow {
    const live = w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting;
    const d = w.dispatch ? dispatches.find((x) => x.id === w.dispatch) : undefined;
    const fp = [
      w.status,
      String(w.started_at ?? ""),
      String(w.heartbeat_ts ?? 0),
      String(d?.done_at ?? ""),
      String(d?.attempt ?? 0),
      dispatches.length,
      StatsService.of().logStats(w.log).size,
      // 积分分摊可能晚于结束记录，结构指纹包含积分值。
      String(root ? CreditLedgerService.of().creditOfWorker(root, w.id) ?? "" : ""),
    ].join("|");
    if (!live) {
      const hit = state.costRowCache.get(w.id);
      if (hit && hit.fp === fp) return hit.row;
    }
    const row: ThreadCostRow = {
      id: w.id,
      shard: w.shard ?? "",
      ...StatsService.of().workerCost(w, dispatches, nowSec),
      usage: UsageService.of().workerUsageRow(w, dispatches, root),
    };
    if (!live) {
      if (state.costRowCache.size >= LIMITS.costRowCacheMax) state.costRowCache.clear();
      state.costRowCache.set(w.id, {fp, row});
    }
    return row;
  }

  costRowsWith(workers: readonly WorkerRecord[], dispatches: readonly Dispatch[], root = ""): ThreadCostRow[] {
    const nowSec = Date.now() / 1000;
    const rows: ThreadCostRow[] = workers.map((w) => StatsService.of().costRowOf(w, dispatches as Dispatch[], nowSec, root));
    const served = new Set(workers.map((w) => w.dispatch));
    const keys = new Set(rows.map((r) => r.id));
    for (const d of dispatches) {
      if (d.status !== DISPATCH_STATUS.open && d.status !== DISPATCH_STATUS.claimed) continue;
      if (d.id && served.has(d.id)) continue;
      const key = d.shard ? `shard:${d.shard}` : d.id;
      if (keys.has(key)) continue;
      keys.add(key);
      rows.push({
        id: key,
        shard: d.shard ?? "",
        output_bytes: 0,
        duration_sec: 0,
        spawn_count: StatsService.of().spawnCountFor(DirectiveRefRules.of().laneKeyOf(d), dispatches),
        usage: UsageService.of().noUsage(d.at, SourcesService.of().dispatchModel(d)),
      });
    }
    return StatsService.of().fillContextWindow(rows, root, (r) => r.id);
  }

  /**
   * 补齐每行数值的上下文分母。
   *
   * 分母按任务作用域分别取：监工的窗口由 {@link buildSupervisorContextView} 单独算，这里只处理工作进程。
   * 行上的工作进程 id 先归一到任务会话基名，同一任务换代、重派后的设置保持延续；任务未单设时
   * 回落到全局默认窗口。两种取值最后都不超过该行模型的真实窗口。
   */
  fillContextWindow<T extends { usage: { model: string; context_window: number | null } }>(
    rows: T[],
    root = "",
    scopeOf?: (row: T) => string,
  ): T[] {
    const normalize = root ? WindowConfigService.of().scopeNormalizer(root) : null;
    for (const r of rows) {
      const u = r.usage;
      if (!u.model) continue;
      const rawScope = scopeOf ? scopeOf(r) : "default";
      const scope = normalize ? normalize(rawScope) : "default";
      const limits = Limits.of();
      // 默认作用域直接读默认值；任务作用域先取单设，再回落到默认配置（含内置 600k）。
      const chosen = root
        ? (scope !== "default" ? limits.readCtxWindowChosen(root, scope) : null)
          ?? limits.readCtxWindow(root, "default")
        : null;
      const w = limits.effectiveCtxWindow(u.model, u.context_window, chosen);
      if (w !== u.context_window) r.usage = {...u, context_window: w};
    }
    return rows;
  }

  pickCurrentCostRows(
    rows: readonly ThreadCostRow[],
    workers: readonly WorkerRecord[],
    dispatches: readonly Dispatch[],
  ): ThreadCostRow[] {
    const byId = new Map(rows.map((r) => [r.id, r]));
    const picked: ThreadCostRow[] = [];
    const liveIds = new Set<string>();
    for (const w of workers) {
      if (w.status !== WORKER_STATUS.running && w.status !== WORKER_STATUS.starting) continue;
      liveIds.add(w.id);
      const r = byId.get(w.id);
      if (r) picked.push(r);
    }
    const rest = workers
      .filter((w) => !liveIds.has(w.id))
      .sort((a, b) => String(b.started_at ?? "").localeCompare(String(a.started_at ?? "")))
      .slice(0, Math.max(0, LIMITS.metricsCostRowsMax - picked.length));
    for (const w of rest) {
      const r = byId.get(w.id);
      if (r) picked.push(r);
    }
    for (const d of dispatches) {
      if (d.status !== DISPATCH_STATUS.open && d.status !== DISPATCH_STATUS.claimed) continue;
      for (const key of [d.shard ? `shard:${d.shard}` : "", d.id]) {
        const r = key ? byId.get(key) : undefined;
        if (r && !picked.includes(r)) picked.push(r);
      }
    }
    return picked;
  }

  costTotals(rows: readonly ThreadCost[]): {
    total_duration_sec: number;
    total_output_bytes: number;
    total_spawn_count: number;
  } {
    let duration = 0;
    let output = 0;
    let spawns = 0;
    for (const r of rows) {
      duration += r.duration_sec;
      output += r.output_bytes;
      spawns += r.spawn_count;
    }
    return {total_duration_sec: duration, total_output_bytes: output, total_spawn_count: spawns};
  }

  tokenTotals(figs: readonly UsageFigures[]): {
    total_input_tokens: number | null;
    total_output_tokens: number | null;
    total_tokens: number | null;
    total_cache_read_tokens: number | null;
    usage_reported: number;
    usage_unreported: number;
    billing_unit: string;
    total_credit: number | null;
    credit_unit: string;
  } {
    const sum = (pick: (f: UsageFigures) => number | null): number | null => {
      let total = 0;
      let hit = 0;
      for (const f of figs) {
        const v = pick(f);
        if (v === null) continue;
        total += v;
        hit++;
      }
      return hit > 0 ? total : null;
    };
    const cost = sum((f) => f.cost_usd);
    const input = sum((f) => f.input_tokens);
    const reported = figs.filter((f) => f.reported).length;
    const credit = sum((f) => f.credit);
    return {
      total_input_tokens: input,
      total_output_tokens: sum((f) => f.output_tokens),
      total_tokens: sum((f) => f.total_tokens),
      total_cache_read_tokens: sum((f) => f.cache_read_tokens),
      usage_reported: reported,
      usage_unreported: figs.length - reported,
      billing_unit: credit !== null ? "credit" : cost !== null && cost > 0 ? "usd" : input !== null ? "token" : "",
      total_credit: credit,
      credit_unit: credit !== null ? (figs.map((f) => f.credit_unit).find(Boolean) || "积分") : "",
    };
  }

  /**
   * 将 {@link tokenTotals} 的数值转成外发字段。
   *
   * @param tokens 用量数值。
   * @param fallbackCreditUnit 无工作进程数值时的单位回退：取账号额度单位。`tokens.credit_unit`
   *   为空时若改用 token，与宿主按积分计费的规则不一致。
   */
  usageTotalsOf(
    tokens: ReturnType<StatsService["tokenTotals"]>,
    fallbackCreditUnit: string,
  ): UsageTotals {
    return {
      total_input_tokens: tokens.total_input_tokens,
      total_output_tokens: tokens.total_output_tokens,
      total_tokens: tokens.total_tokens,
      total_cache_read_tokens: tokens.total_cache_read_tokens,
      reported_runs: tokens.usage_reported,
      unreported_runs: tokens.usage_unreported,
      billing_unit: tokens.billing_unit,
      total_credit: tokens.total_credit,
      credit_unit: tokens.credit_unit || fallbackCreditUnit,
    };
  }
}
