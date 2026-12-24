/**
 * 用量记录：从工作进程日志读取 token / 成本 / 耗时 / 模型，按进程与派单两个维度汇总。
 *
 * 无数值的字段为 null，前端显示“未上报”。上下文已用优先取宿主数值，其次取最后一次请求的 input_tokens，都缺时才按会话消息文本估算并标 `context_estimate`，不按日志体积或时长折算。
 */

import {ModelUsageRules} from "../../model/rules/ModelUsageRules";
import {ModelIdentityRules, type ModelIdentity, type ModelResolution} from "../../model/rules/ModelIdentityRules";
import {TextTallyRules} from "../../model/rules/TextTallyRules";
import {Limits} from "../../model/guard/Limits";
import {WORKER_STATUS, WorkersModel, WorkerRecord} from "../../model/record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../../model/record/DispatchReadsModel";
import {BalanceService, type BalanceView} from "./BalanceService";
import {CreditLedgerService} from "./CreditLedgerService";


import {
  FAST_MODEL_ALIAS,
  FAST_MODEL_TARGETS,
  SCAN_RULES,
  LogScanModel,
  type AssistAcc,
  type ResultAcc,
  type Scan,
  type ModelUsage
} from "../../model/usage/LogScanModel";


export type {ModelUsage} from "../../model/usage/LogScanModel";


// 计费单位。`token` 表示该模型按 token 计费、宿主不上报金额（`total_cost_usd` 为 0）。
export type BillingUnit = "token" | "usd" | "credit" | "";


// 一次运行的用量数值；缺失字段一律为 null。
export interface UsageFigures {
  // 输入 token（`usage.input_tokens`；无 result 时为各次请求之和）
  input_tokens: number | null;
  // 输出 token
  output_tokens: number | null;
  // 缓存命中读取的 token（`cache_read_input_tokens`）
  cache_read_tokens: number | null;
  // 写入缓存的 token（`cache_creation_input_tokens`）
  cache_write_tokens: number | null;
  // 输入 + 输出；缓存命中是输入的一部分，不重复加
  total_tokens: number | null;
  // 宿主上报的美元成本；`total_cost_usd` 为 0 表示该模型不采用美元计价
  cost_usd: number | null;
  // 该次运行的计费方式，前端据此决定显示金额 / tokens / 积分
  billing_unit: BillingUnit;
  // 积分消耗（积分记录按时间窗分摊；无分摊记录时为 null，界面改用 token 显示）
  credit: number | null;
  // 积分单位；无来源时为空串
  credit_unit: string;
  // 宿主是否按积分计费，属账号级事实；积分数值缺失时界面按“积分未上报”显示，不以 token 代替。
  credit_metered: boolean;
  // 最后一次请求时上下文已用 token（宿主 `_meta` 数值，或最后一次请求的 input_tokens）
  context_used: number | null;
  // 已用是否为估算值：宿主未上报占用时按本会话消息文本折算
  context_estimate: boolean;
  // 已用是否超过生效上限；为 true 时 `context_used` 已夹到上限
  context_over: boolean;
  // 该模型生效的上下文窗口（宿主数值经默认表校正，见 core/limits 的 resolveContextWindow）。
  context_window: number | null;
  // 运行时长（优先 `result.duration_ms`，否则起止时间差）
  duration_ms: number | null;
  // 会话轮数（`result.num_turns`）
  num_turns: number | null;
  // 完整模型 id，例如 `deepseek-v4.1-flash`；拼写变体归一到请求 id，跨身份替换时取实际回报 id
  model: string;
  // 模型版本段（id 去除厂商前缀），例如 `v4.1-flash`；CLI 仅提供 id，无单独构建号
  model_version: string;
  // 请求传入宿主的模型 id（工作进程记录的 model；排队行取派单固化的模型），缺失时为空串
  model_requested: string;
  // 宿主日志回报的实际模型名（归一前最后一个有效值），无回报时为空串
  model_observed: string;
  // 请求模型与实际模型的一致性状态：matched 一致、spelling_variant 拼写变体、substituted 跨身份替换、unknown 无法判定
  model_resolution: ModelResolution;
  // 跨身份替换时供看板消息与事件使用的说明文案；其余状态为空串
  model_notice: string;
  // 开始时刻（工作进程记录的 `started_at`）
  started_at: string;
  // 结束时刻（result 时间戳 > 最后一条带时间戳的行 > 派单结束时刻）
  ended_at: string;
  // 最后一次模型回复时刻：优先取 `result` 行，其次取最后一条带占用信息的 assistant 行；无法判定时为空串。
  replied_at: string;
  // 数值来源：官方汇总 / 日志逐条求和 / 无
  source: "result" | "stream" | "mixed" | "none";
  // 是否有真实数值
  reported: boolean;
  // 无数值时的原因说明；有数值时为空串。
  unavailable_reason: string;
  // 按模型拆分的 token（`modelUsage` 原样）
  models: Record<string, ModelUsage>;
}


// 字段沿用宿主 usage 的 snake_case 命名，不转 camelCase。
export interface UsageRow extends UsageFigures {
  // 进程 id / 派单 id，视维度而定
  id: string;
  // 该行覆盖的运行次数（进程维度恒 1）
  runs: number;
  // 其中有真实数值的次数
  reported_runs: number;
  // 其中没有数值的次数
  unreported_runs: number;
  // 进程维度：所属派单；派单维度为空串
  dispatch: string;
  shard: string;
  // 派单维度：该派单的工作进程 id 列表
  workers: string[];
  // 该行覆盖的派单数
  dispatches: number;
}


export interface UsageLedger {
  at: string;
  // 计费规则说明，前端与报告共用同一段话
  unit: { billing_unit: BillingUnit; credit_unit: string; note: string };
  // 数据来源与解析规则，随记录一起下发供报告复现。
  source: { files: string[]; rules: string[] };
  totals: UsageRow;
  by_worker: UsageRow[];
  by_dispatch: UsageRow[];
  balance: BalanceView;
}


const CREDIT_UNIT = "积分";

const UNIT_NOTE =
  "token 按宿主 usage 原值显示；账号余额与已用积分来自计费接口，单位是积分；金额仅在宿主上报非零 total_cost_usd 时显示。";


export const NO_USAGE_REASON =
  "未上报：进程日志里无 stream-json 的 usage 行（宿主以纯文本输出，或进程在写出 result 前被终止）。";


/**
 * 顶栏上下文取当前运行工作进程中最满的一条，无运行进程时回退到最近一次运行。
 *
 * 监工为 node 进程，不调用模型，无 token 上下文；数值属于工作进程。
 */
export interface ContextView {
  used: number | null;
  window: number | null;
  // 估算值，界面加 `≈`
  estimate: boolean;
  // 超限；`used` 已夹到 `window`
  over: boolean;
  model: string;
  model_version: string;
  worker: string;
  at: string;
  reason: string;
}

export class UsageService {
  private static instance: UsageService | null = null;

  static of(): UsageService {
    return (UsageService.instance ??= new UsageService());
  }

  private emptyFigures(startedAt: string, endedAt: string, model: string, reason: string): UsageFigures {
    return {
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      total_tokens: null,
      cost_usd: null,
      billing_unit: "",
      credit: null,
      credit_unit: "",
      credit_metered: false,
      context_used: null,
      context_estimate: false,
      context_over: false,
      context_window: null,
      duration_ms: null,
      num_turns: null,
      model,
      model_version: ModelUsageRules.of().modelVersion(model),
      model_requested: "",
      model_observed: "",
      model_resolution: "unknown",
      model_notice: "",
      started_at: startedAt,
      ended_at: endedAt,
      replied_at: "",
      source: "none",
      reported: false,
      unavailable_reason: reason,
      models: {},
    };
  }

  // 排队中的派单尚无数值，字段均为 null。
  noUsage(startedAt = "", model = ""): UsageFigures {
    const figs = UsageService.of().emptyFigures(startedAt, "", model, NO_USAGE_REASON);
    // 排队行的 model 取自派单固化值：此时尚无日志回报，请求模型与展示模型均先取该值，resolution 保持 unknown。
    figs.model_requested = model;
    return figs;
  }

  // 将身份结论写入用量行：身份对象使用短字段名，用量行使用 model_ 前缀，统一在此映射，避免遗漏字段。
  private applyIdentity(figs: UsageFigures, identity: ModelIdentity): void {
    figs.model = identity.model;
    figs.model_requested = identity.requested;
    figs.model_observed = identity.observed;
    figs.model_resolution = identity.resolution;
    figs.model_notice = identity.notice;
  }

  // 核对请求模型与日志回报的实际模型身份；展示名归一规则统一收敛在 ModelIdentityRules。
  private modelIdentityOf(
    w: WorkerRecord,
    res: { model: string } | null,
    assist: AssistAcc | undefined,
    scan: Scan | null,
  ): ModelIdentity {
    let observed = UsageService.of().displayModelOf(res, assist);
    const allObserved = scan ? [...scan.observedModels] : [];
    // 进程刚启动且仅有 system 类型的 init 行时，尚不存在 assistant 或 result 主模型；
    // 取最早的主链路回报作为回退值，使静默别名替换能在首次生成前被发现并中止。
    if (!observed && allObserved.length) observed = allObserved[allObserved.length - 1] ?? "";
    return ModelIdentityRules.of().resolve({
      requested: TextTallyRules.of().str(w.model ?? ""),
      observed,
      allObserved,
      // fast-model 是监工自有的路由别名；使用别名后由宿主路由到具体模型属于设计内行为，不视为替换。
      routedAliases: [FAST_MODEL_ALIAS],
    });
  }

  private atSec(s: string): number {
    const t = Date.parse(s);
    return Number.isFinite(t) ? t / 1000 : 0;
  }

  // 积分取账号级记录，与日志是否可读无关：日志被清理后已有分摊记录仍需显示。
  private creditOf(root: string, workerId: string): {credit: number | null; unit: string} {
    if (!root) return {credit: null, unit: ""};
    return {credit: CreditLedgerService.of().creditOfWorker(root, workerId), unit: CreditLedgerService.of().creditUnit(root)};
  }

  // R4：既无 result，也无 usage 行与可估算的消息文本。
  private hasNoUsage(
    res: { input: number; output: number } | null,
    assist: AssistAcc | undefined,
  ): boolean {
    return !res && (!assist || (assist.turns === 0 && TextTallyRules.of().estimateContextTokens(assist.ctxChars) === 0));
  }

  // 展示用模型名：日志里出现过具体模型时，不显示路由别名。
  private displayModelOf(res: { model: string } | null, assist: AssistAcc | undefined): string {
    const raw = res?.model || assist?.model || "";
    return raw === FAST_MODEL_ALIAS && assist?.concreteModel ? assist.concreteModel : raw;
  }

  // 空判定同 hasNoUsage；积分不依赖日志，仍按账号记录带上。
  private unreportedFigures(
    startedAt: string,
    endedAt: string,
    model: string,
    credit: number | null,
    creditUnitStr: string,
    repliedAt = "",
  ): UsageFigures {
    const figs = UsageService.of().emptyFigures(startedAt, endedAt, model, NO_USAGE_REASON);
    figs.replied_at = repliedAt;
    figs.duration_ms = UsageService.of().durationFrom(startedAt, endedAt, null);
    if (credit !== null) {
      figs.credit = credit;
      figs.credit_unit = creditUnitStr || "积分";
      figs.billing_unit = "credit";
      figs.credit_metered = creditUnitStr !== "";
    }
    return figs;
  }

  // 上下文已用与生效窗口：已用一律夹到上限，超过时保留 `context_over` 标记。
  private contextFiguresOf(
    res: { contextUsed: number | null; models: Record<string, ModelUsage> } | null,
    assist: AssistAcc | undefined,
    model: string,
  ): { used: number | null; estimate: boolean; over: boolean; window: number | null } {
    // 上下文已用优先取 `_meta` 数值，其次取最后一次 assistant 请求的 input_tokens；
    // `result` 的 usage 为整轮累计值，不作为占用。
    const hostCtx = res?.contextUsed ?? assist?.contextUsed ?? assist?.promptContext ?? null;
    const estimated = hostCtx === null && assist ? TextTallyRules.of().estimateContextTokens(assist.ctxChars) : 0;
    const rawCtx = hostCtx ?? (estimated > 0 ? estimated : null);
    const models = res?.models ?? {};
    // 窗口按展示模型校正；`modelUsage` 的别名键可能仅有 300k 占位值，不按该值压低真实窗口。
    const hostWin = model ? (models[model]?.context_window ?? UsageService.of().firstWindow(models)) : UsageService.of().firstWindow(models);
    const win = Limits.of().resolveContextWindow(model, hostWin);
    const over = rawCtx !== null && win !== null && win > 0 && rawCtx > win;
    const used = rawCtx !== null && win !== null && win > 0 ? Math.min(rawCtx, win) : rawCtx;
    return {used, estimate: hostCtx === null && used !== null, over, window: win};
  }

  workerUsage(w: WorkerRecord, dispatches: readonly Dispatch[] = [], root = ""): UsageFigures {
    const scan = w.log ? LogScanModel.of().scanLog(w.log) : null;
    const d = w.dispatch ? dispatches.find((x) => x.id === w.dispatch) : undefined;
    const doneAt = d?.done_at ? String(d.done_at) : "";
    const startedAt = TextTallyRules.of().str(w.started_at);
    const res = scan?.result ?? null;
    const assist = scan?.assist;
    const identity = UsageService.of().modelIdentityOf(w, res, assist, scan);
    const model = identity.model;
    const endedAt = res?.at || scan?.lastTs || doneAt || "";
    // 最后一轮模型回复：优先取整轮收尾的 result 行；缺少 result 时，取最后一条带占用信息的 assistant 行。
    const repliedAt = res?.at || assist?.contextAt || assist?.promptAt || "";
    const {credit, unit: creditUnitStr} = UsageService.of().creditOf(root, w.id);
    if (UsageService.of().hasNoUsage(res, assist)) {
      const figs = UsageService.of().unreportedFigures(startedAt, endedAt || TextTallyRules.of().str(w.heartbeat_at), model, credit, creditUnitStr, repliedAt);
      // 未上报仅表示没有 token 用量数值；只要日志中存在模型回报，身份核对结论仍须输出到看板。
      UsageService.of().applyIdentity(figs, identity);
      return figs;
    }

    const input = res ? res.input : (assist?.input ?? 0);
    const output = res ? res.output : (assist?.output ?? 0);
    const cacheRead = res ? res.cacheRead : (assist?.cacheRead ?? 0);
    const cacheWrite = res ? res.cacheWrite : (assist?.cacheWrite ?? 0);
    const costUsd = res?.costUsd ?? null;
    // 无分摊数值时 `credit` 为 null，仍按 token 计价。
    const ctx = UsageService.of().contextFiguresOf(res, assist, model);
    const models = res?.models ?? {};

    return {
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
      total_tokens: input + output,
      cost_usd: costUsd,
      // R8：金额为 0 / 缺失 -> 不采用美元计价；有积分分摊数值 -> 按积分计费。
      billing_unit: credit !== null ? "credit" : costUsd !== null && costUsd > 0 ? "usd" : "token",
      credit,
      credit_unit: credit !== null ? creditUnitStr || "积分" : "",
      credit_metered: creditUnitStr !== "",
      context_used: ctx.used,
      context_estimate: ctx.estimate,
      context_over: ctx.over,
      context_window: ctx.window,
      duration_ms: UsageService.of().durationFrom(startedAt, endedAt, res?.durationMs ?? null),
      num_turns: res?.numTurns ?? assist?.turns ?? null,
      model: identity.model,
      model_requested: identity.requested,
      model_observed: identity.observed,
      model_resolution: identity.resolution,
      model_notice: identity.notice,
      model_version: ModelUsageRules.of().modelVersion(identity.model),
      started_at: startedAt,
      ended_at: endedAt,
      replied_at: repliedAt,
      source: res ? "result" : "stream",
      // 有 assistant 行不等于有数值：usage 未落盘时按“未上报”处理，不记为 0。
      ...(input + output + cacheRead + cacheWrite > 0 || res
        ? {reported: true, unavailable_reason: ""}
        : {
          reported: false,
          unavailable_reason: "未上报：日志里尚无 token 数值。",
        }),
      models,
    };
  }

  // 获取第一条带窗口的宿主数值，按条目自身的模型名校正后返回；别名键的占位值会压低具体模型窗口。
  private firstWindow(models: Record<string, ModelUsage>): number | null {
    for (const [m, u] of Object.entries(models)) {
      if (u.context_window !== null) return Limits.of().resolveContextWindow(m, u.context_window);
    }
    return null;
  }

  // 时长：官方毫秒优先；否则起止时间差；两者均不可用时为 null（不写入 0）。
  private durationFrom(startedAt: string, endedAt: string, fromResult: number | null): number | null {
    if (fromResult !== null && fromResult >= 0) return Math.round(fromResult);
    const a = UsageService.of().atSec(startedAt);
    const b = UsageService.of().atSec(endedAt);
    if (a > 0 && b > a) return Math.round((b - a) * 1000);
    return null;
  }

  private sumOrNull(values: Array<number | null>): number | null {
    let sum = 0;
    let hit = 0;
    for (const v of values) {
      if (v === null) continue;
      sum += v;
      hit++;
    }
    return hit > 0 ? sum : null;
  }

  // 获取出现次数最多的非空字符串；均为空时返回空串。
  private dominant(values: readonly string[]): string {
    const counts = new Map<string, number>();
    for (const v of values) {
      if (!v) continue;
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    let best = "";
    let n = 0;
    for (const [k, c] of counts) {
      if (c > n) {
        best = k;
        n = c;
      }
    }
    return best;
  }

  // 将多行合成一行：数值求和，模型取出现次数最多者，来源取最弱一档。
  private combine(id: string, rows: readonly UsageRow[]): UsageRow {
    const reported = rows.filter((r) => r.reported);
    const source = UsageService.of().combinedSourceOf(reported);
    const models = UsageService.of().mergeModelUsage(rows);
    const model = UsageService.of().dominant(rows.map((r) => r.model));
    // 汇总行的请求模型与回报模型各取出现次数最多的值；一致性取最低级别：任一行为跨身份替换即标记为替换，其次为拼写变体。
    const modelRequested = UsageService.of().dominant(rows.map((r) => r.model_requested));
    const modelObserved = UsageService.of().dominant(rows.map((r) => r.model_observed));
    const modelResolution = UsageService.of().combineResolution(rows.map((r) => r.model_resolution));
    const modelNotice =
      rows.find((r) => r.model_resolution === "substituted" && r.model_notice)?.model_notice ?? "";
    const starts = rows.map((r) => r.started_at).filter(Boolean).sort();
    const ends = rows.map((r) => r.ended_at).filter(Boolean).sort();
    // 合并多行时，最后一次模型回复取最晚的一次。
    const replied = rows.map((r) => r.replied_at).filter(Boolean).sort().pop() ?? "";
    const input = UsageService.of().sumOrNull(rows.map((r) => r.input_tokens));
    const output = UsageService.of().sumOrNull(rows.map((r) => r.output_tokens));
    const cost = UsageService.of().sumOrNull(rows.map((r) => r.cost_usd));
    const credit = UsageService.of().sumOrNull(rows.map((r) => r.credit));
    const creditUnitStr = rows.map((r) => r.credit_unit).find(Boolean) ?? "";
    return {
      id,
      runs: rows.reduce((n, r) => n + r.runs, 0),
      reported_runs: rows.reduce((n, r) => n + r.reported_runs, 0),
      unreported_runs: rows.reduce((n, r) => n + r.unreported_runs, 0),
      dispatch: "",
      shard: UsageService.of().dominant(rows.map((r) => r.shard)),
      workers: rows.flatMap((r) => (r.workers.length ? r.workers : [r.id])),
      dispatches: new Set(rows.map((r) => r.dispatch).filter(Boolean)).size,
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: UsageService.of().sumOrNull(rows.map((r) => r.cache_read_tokens)),
      cache_write_tokens: UsageService.of().sumOrNull(rows.map((r) => r.cache_write_tokens)),
      total_tokens: input !== null && output !== null ? input + output : null,
      cost_usd: cost,
      billing_unit: credit !== null ? "credit" : cost !== null && cost > 0 ? "usd" : input !== null ? "token" : "",
      credit,
      credit_unit: credit !== null ? creditUnitStr || "积分" : "",
      credit_metered: rows.some((r) => r.credit_metered),
      context_used: reported.length ? UsageService.of().maxOrNull(reported.map((r) => r.context_used)) : null,
      // 汇总行只要有一条估算或超限即标出，不因合并丢失判定依据。
      context_estimate: reported.some((r) => r.context_estimate),
      context_over: reported.some((r) => r.context_over),
      context_window: UsageService.of().maxOrNull(rows.map((r) => r.context_window)),
      duration_ms: UsageService.of().sumOrNull(rows.map((r) => r.duration_ms)),
      num_turns: UsageService.of().sumOrNull(rows.map((r) => r.num_turns)),
      model,
      model_version: ModelUsageRules.of().modelVersion(model),
      model_requested: modelRequested,
      model_observed: modelObserved,
      model_resolution: modelResolution,
      model_notice: modelNotice,
      started_at: starts[0] ?? "",
      ended_at: ends[ends.length - 1] ?? "",
      replied_at: replied,
      source,
      reported: reported.length > 0,
      unavailable_reason: reported.length > 0 ? "" : NO_USAGE_REASON,
      models,
    };
  }

  // 汇总行的模型一致性：跨身份替换最严重，其次为拼写变体；存在一致行即记为 matched，全部未知时才记为 unknown。
  private combineResolution(list: readonly ModelResolution[]): ModelResolution {
    if (list.includes("substituted")) return "substituted";
    if (list.includes("spelling_variant")) return "spelling_variant";
    if (list.includes("matched")) return "matched";
    return "unknown";
  }

  // 汇总行的判定规则：均无数值记 none；均同源取样例源，混合记 mixed。
  private combinedSourceOf(reported: readonly UsageRow[]): UsageFigures["source"] {
    if (reported.length === 0) return "none";
    if (reported.every((r) => r.source === "result")) return "result";
    if (reported.every((r) => r.source === "stream")) return "stream";
    return "mixed";
  }

  // 多个模型的数值按条目逐项求和；窗口与输出上限取第一条有值的（同模型不会漂移）。
  private mergeModelUsage(rows: readonly UsageRow[]): Record<string, ModelUsage> {
    const models: Record<string, ModelUsage> = {};
    for (const r of rows) {
      for (const [k, v] of Object.entries(r.models)) {
        const cur = models[k];
        if (!cur) {
          models[k] = {...v};
          continue;
        }
        cur.input_tokens = UsageService.of().sumOrNull([cur.input_tokens, v.input_tokens]);
        cur.output_tokens = UsageService.of().sumOrNull([cur.output_tokens, v.output_tokens]);
        cur.cache_read_tokens = UsageService.of().sumOrNull([cur.cache_read_tokens, v.cache_read_tokens]);
        cur.cache_write_tokens = UsageService.of().sumOrNull([cur.cache_write_tokens, v.cache_write_tokens]);
        cur.context_window = cur.context_window ?? v.context_window;
        cur.max_output_tokens = cur.max_output_tokens ?? v.max_output_tokens;
      }
    }
    return models;
  }

  // 上下文已用取最大值；同一任务根下并行会话取占用最高的一条。
  private maxOrNull(values: Array<number | null>): number | null {
    let best: number | null = null;
    for (const v of values) {
      if (v === null) continue;
      if (best === null || v > best) best = v;
    }
    return best;
  }

  workerUsageRow(w: WorkerRecord, dispatches: readonly Dispatch[] = [], root = ""): UsageRow {
    const figs = UsageService.of().workerUsage(w, dispatches, root);
    return {
      ...figs,
      id: w.id,
      runs: 1,
      reported_runs: figs.reported ? 1 : 0,
      unreported_runs: figs.reported ? 0 : 1,
      dispatch: TextTallyRules.of().str(w.dispatch),
      shard: TextTallyRules.of().str(w.shard ?? ""),
      workers: [w.id],
      dispatches: 1,
    };
  }

  // 排队中的派单无日志可读，不生成零值行。
  collectWorkerUsage(root: string): UsageRow[] {
    const dispatches = DispatchReadsModel.of().readDispatches(root);
    return WorkersModel.of().listWorkers(root).map((w) => UsageService.of().workerUsageRow(w, dispatches, root));
  }

  // 非工作进程消耗（无活跃进程期间的账号增量）单列一行，计入合计。
  private supervisorUsageRow(root: string): UsageRow | null {
    const credit = CreditLedgerService.of().creditOfSupervisor(root);
    if (credit === null) return null;
    const unit = CreditLedgerService.of().creditUnit(root) || "积分";
    return {
      ...UsageService.of().emptyFigures("", "", "", ""),
      id: "capitalist",
      runs: 1,
      reported_runs: 1,
      unreported_runs: 0,
      dispatch: "",
      shard: "",
      workers: ["capitalist"],
      dispatches: 1,
      // 该行仅有积分数值，无日志可解析 token；按有数值处理，避免界面判为“未上报”。
      reported: true,
      credit,
      credit_unit: unit,
      billing_unit: "credit",
      credit_metered: true,
    };
  }

  // 构建用量汇总：三个维度、合计与余额；各行按用量降序，数值为 null 的排最后。
  buildUsageLedger(root: string): UsageLedger {
    const workers = UsageService.of().collectWorkerUsage(root);
    // 非工作进程消耗桶不进入派单维度，仅在进程维度列出并计入合计。
    const supervisorRow = UsageService.of().supervisorUsageRow(root);
    const allRows = supervisorRow ? [...workers, supervisorRow] : workers;

    const byDispatch = new Map<string, UsageRow[]>();
    for (const r of workers) {
      const key = r.dispatch || `shard:${r.shard}`;
      const list = byDispatch.get(key);
      if (list) list.push(r);
      else byDispatch.set(key, [r]);
    }
    const dispatchRows = [...byDispatch.entries()].map(([id, rows]) => {
      const row = UsageService.of().combine(id, rows);
      return {...row, id, dispatch: id, shard: UsageService.of().dominant(rows.map((r) => r.shard))};
    });

    const totals: UsageRow = {
      ...UsageService.of().combine("total", allRows),
      id: "total",
      dispatch: "",
    };

    const sortRows = (rows: UsageRow[]): UsageRow[] =>
      rows.sort((a, b) => (b.total_tokens ?? -1) - (a.total_tokens ?? -1) || a.id.localeCompare(b.id));

    return {
      at: new Date().toISOString(),
      unit: {billing_unit: "token", credit_unit: CREDIT_UNIT, note: UNIT_NOTE},
      source: {
        files: [
          ".capitalist/workers/<id>.log（stream-json：type=assistant 的 message.usage、type=result 的汇总）",
          ".capitalist/workers/<id>.json（started_at / dispatch / shard）",
          ".capitalist/inbox/dispatch.jsonl（派单 model 与 done_at）",
          "账号余额与已用积分：本进程不读取宿主令牌，数据不可用（见 balance.ts）。",
        ],
        rules: [...SCAN_RULES],
      },
      totals,
      by_worker: sortRows(allRows),
      by_dispatch: sortRows(dispatchRows),
      balance: BalanceService.of().balanceView(root),
    };
  }

  buildContextView(root: string): ContextView {
    const workers = WorkersModel.of().listWorkers(root);
    const rowsOf = (pool: readonly WorkerRecord[]): UsageRow[] =>
      pool
        .map((w) => UsageService.of().workerUsageRow(w))
        .filter((r) => r.context_used !== null)
        .sort((a, b) => (b.context_used ?? 0) - (a.context_used ?? 0));
    // 优先获取运行中进程；其尚无数值时回退到所有历史进程。
    const live = workers.filter((w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting);
    const rows = rowsOf(live).length ? rowsOf(live) : rowsOf(workers);
    const top = rows[0];
    // 运行中日志不含 `modelUsage.contextWindow` 时，从同模型的其他条目获取窗口；不可用则保留 null。
    const windowOf = (model: string): number | null => {
      if (!model) return null;
      for (const r of [...rows, ...rowsOf(workers)]) {
        if (r.model === model && r.context_window !== null) return r.context_window;
      }
      return null;
    };
    if (!top) {
      return {
        used: null,
        window: null,
        estimate: false,
        over: false,
        model: "",
        model_version: "",
        worker: "",
        at: "",
        reason: "未上报：日志里无 contextUsed 数值，也无可估算的会话消息",
      };
    }
    const win = top.context_window ?? windowOf(top.model);
    // 窗口取自其他行时，按该分母重新夹取已用。
    const rawUsed = top.context_used;
    const over = top.context_over || (rawUsed !== null && win !== null && win > 0 && rawUsed > win);
    const used = rawUsed !== null && win !== null && win > 0 ? Math.min(rawUsed, win) : rawUsed;
    return {
      used,
      window: win,
      estimate: top.context_estimate,
      over,
      model: top.model,
      model_version: top.model_version,
      worker: top.id,
      at: top.ended_at || top.started_at,
      reason: "",
    };
  }

  // 测试与诊断用：清空扫描缓存。
  __resetUsageCache(): void {
    LogScanModel.of().clearScanCache();
  }
}
