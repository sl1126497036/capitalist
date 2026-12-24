/**
 * 工作进程日志的增量扫描：将 stream-json 行解析为 token / 上下文数值。
 * 只读新追加的整行，末尾半行留待下次；计费与展示规则在 `service/usage`。
 */

import {TALLY_SKIP_KEYS, TextTallyRules} from "../rules/TextTallyRules";
import {ModelUsageRules} from "../rules/ModelUsageRules";
import {closeSync, openSync, readSync, statSync} from "node:fs";


export interface ModelUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  /** 宿主原值；生效窗口在 {@link UsageFigures.context_window}，两者不可混用 */
  context_window: number | null;
  max_output_tokens: number | null;
}


/** 宿主快速模型的路由别名；日志出现具体模型后显示具体模型，否则按 {@link FAST_MODEL_TARGETS} 标注。 */
export const FAST_MODEL_ALIAS = "fast-model";

// 别名实际对应的两个模型（宿主在两者之间路由，与监工默认模型的轮换列表一致）。
export const FAST_MODEL_TARGETS: readonly string[] = ["deepseek-v4.1-flash", "glm-5.3-flash"];


// 解析规则随 `/api/usage` 下发，供报告引用，与代码保持一致。
export const SCAN_RULES: readonly string[] = [
  "R1 assistant 行 = 一次模型请求；同一 message.id 重复出现（流式分片）只算第一次。",
  "R2 有 type=result 行时以该行为唯一依据（source=result），usage 字段原样采用，不再叠加 assistant 行，避免重复计数。",
  "R3 无 result（运行中 / 被 kill）时用去重后的 assistant 行求和（source=stream），标为不完整。",
  "R4 日志里无 usage 时（宿主以纯文本输出，或进程在写出 result 前退出），source 记为 none，数值全为 null，界面显示“未上报”。",
  "R5 模型取 message.model；版本取 id 的厂商后段（CLI 只给模型 id，无单独构建号）。",
  "R6 上下文已用优先取 _meta 里以 /contextUsed 结尾的键；没有时取最后一条 assistant 行的 message.usage.input_tokens（本次请求送入模型的提示 token 总数，含缓存命中）；两者都没有时才按本会话消息文本估算（含工具结果与 thinking，中文 3 字符/token、其余 4 字符/token），估算值标 context_estimate、界面加 ≈；已用一律限制在生效上限内，超过时按上限显示并标 context_over。上限取 modelUsage[model].contextWindow，宿主未上报或仅上报 300k 占位值时按模型默认表补齐，宿主上报更大值时以宿主为准。",
  "R7 时长优先取 result.duration_ms；未上报时按 started_at 至结束时刻计算，结束时刻按 result 时间戳、最后一条带时间戳的行、派单 done_at 的顺序取值。",
  "R8 金额取 total_cost_usd；为 0 表示该模型不采用美元计价，billing_unit=token，界面按 token 显示。",
  "R9 积分不从逐次运行的日志读取：credit 取自积分记录（.capitalist/ledger/credits.json，按时间窗将计费接口账号级已用积分的增量分摊给窗口内活跃的工作进程；账号级数值含同账号宿主内的对话与监工自身调用）；无活跃进程期间的增量记入 capitalist 独立行（不属于任何工作进程）；记录里无该工作进程的分摊记录（面板未打开、未取得快照）时 credit 为 null，界面改用 token 显示，不以 0 代替。",
  `R10 模型数值不显示路由别名：${FAST_MODEL_ALIAS} 在日志里出现具体模型后显示具体模型，从未记录过时展示层标注其实际对应的两个模型（${FAST_MODEL_TARGETS.join(" / ")}）。`,
];


// 本文件的阈值。调参只改此处。
const LIMITS = Object.freeze({scanCacheMax: 512});

// 本模块的可变状态。模块外不可见。
const state = {scans: new Map<string, Scan>()};


export interface AssistAcc {
  // 已计入的 message.id：流式分片会重复下发同一条消息，累加前必须去重
  seen: Set<string>;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  turns: number;
  model: string;
  // 日志里出现过的第一个非别名模型（`fast-model` 只是路由别名，具体模型以实际日志为准）。
  concreteModel: string;
  contextUsed: number | null;
  contextAt: string;
  // 最后一条带非零 usage 的 assistant 行的 input_tokens：该次请求送入模型的提示总量（含缓存命中）。
  promptContext: number | null;
  promptAt: string;
  // 本会话所有消息的字符统计，用于宿主未上报占用时的兜底估算；增量扫描只累计新行。
  ctxChars: TextTally;
  lastTs: string;
}


// `type=result` 行的汇总数据。
export interface ResultAcc {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number | null;
  durationMs: number | null;
  numTurns: number | null;
  contextUsed: number | null;
  at: string;
  model: string;
  models: Record<string, ModelUsage>;
}


export interface Scan {
  // 已消费到的文件字节位置（rest 之前的整行均已解析）
  offset: number;
  // 末尾半行在下一次追加时接续，使整行可解析。
  rest: Buffer;
  size: number;
  assist: AssistAcc;
  result: ResultAcc | null;
  // 任何一条带 `__timestamp` 的行，用于无 result 时的结束时刻
  lastTs: string;
  /**
   * 主会话链路中出现过的模型 id，来源包括 system init 顶层 model、assistant.message.model、
   * turnUsage.stage.model，以及 result 行 modelUsage 的主模型键（首个键）。
   * 同一 id 仅保留一次，只作为身份核对证据，不参与 token 汇总。
   * 不收集 modelUsage 的其余键：一次会话可能同时上报辅助模型或计费模型，这些键与主模型身份不同，
   * 纳入统计会误判为宿主更换了请求模型。
   */
  observedModels: Set<string>;
}


/**
 * 会话消息文本的字符统计：无 `contextUsed` 时按中文 3 字符/token、其余 4 字符/token 折算，并标 `context_estimate`。
 *
 * 中文与其余字符分桶统计，不拼接整份日志。
 */
export interface TextTally {
  // 中文（含中日韩汉字、CJK 标点与全角字符）字符数
  cjk: number;
  // 其余字符数
  other: number;
}


// 消息内容里不参与字符统计的元数据键。

export class LogScanModel {
  private static instance: LogScanModel | null = null;

  static of(): LogScanModel {
    return (LogScanModel.instance ??= new LogScanModel());
  }

  newAssist(): AssistAcc {
    return {
      seen: new Set(),
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      turns: 0,
      model: "",
      concreteModel: "",
      contextUsed: null,
      contextAt: "",
      promptContext: null,
      promptAt: "",
      ctxChars: TextTallyRules.of().newTextTally(),
      lastTs: "",
    };
  }

  newScan(): Scan {
    return {
      offset: 0,
      rest: Buffer.alloc(0),
      size: 0,
      assist: LogScanModel.of().newAssist(),
      result: null,
      lastTs: "",
      observedModels: new Set(),
    };
  }

  // 记录日志中回报的模型 id；截断超长异常值，避免异常日志行导致集合无限增长。
  noteObserved(scan: Scan, name: unknown): void {
    const v = TextTallyRules.of().str(name).trim();
    if (!v || v.length > 128) return;
    scan.observedModels.add(v);
  }

  // 解析一行 stream-json：先用子串筛掉无关行，再解析含用量、上下文数值或消息正文的行。
  looksInteresting(line: string): boolean {
    return (
      line.includes('"usage"') ||
      line.includes('"modelUsage"') ||
      line.includes("/contextUsed") ||
      line.includes('"type":"assistant"') ||
      line.includes('"type":"user"') ||
      // system/init 行不含 usage 与时间戳，但其顶层 model 是宿主对本次会话模型的最早回报。
      line.includes('"type":"system"') ||
      line.includes('"__timestamp"')
    );
  }

  // assistant 行：累计上下文估算与逐次 token 数值；同一消息的流式分片只算一次。
  consumeAssistantLine(scan: Scan, o: Record<string, unknown>, ts: string): void {
    const msg = o.message;
    if (!msg || typeof msg !== "object") return;
    const m = msg as Record<string, unknown>;
    // 上下文估算按消息正文累计，与 usage 是否可读无关。
    TextTallyRules.of().tallyMessage(scan.assist.ctxChars, m);
    const id = TextTallyRules.of().str(m.id);
    const model = TextTallyRules.of().str(m.model);
    if (model) {
      scan.assist.model = model;
      if (model !== FAST_MODEL_ALIAS && !scan.assist.concreteModel) scan.assist.concreteModel = model;
      LogScanModel.of().noteObserved(scan, model);
    }
    // 部分宿主将计费阶段的实际模型放在 `_meta.turnUsage.stage.model`，其拼写可能与 message.model 不同。
    const stageModel = ModelUsageRules.of().stageModelOf(o._meta);
    if (stageModel) LogScanModel.of().noteObserved(scan, stageModel);
    const used = ModelUsageRules.of().contextUsedOf(o._meta);
    if (used !== null && ts >= scan.assist.contextAt) {
      scan.assist.contextUsed = used;
      scan.assist.contextAt = ts;
    }
    const u = m.usage;
    if (!u || typeof u !== "object") return;
    // 上下文占用取最后一次请求的 input_tokens；流式分片里该值为 0，只在有数值时更新。
    const prompt = TextTallyRules.of().num((u as Record<string, unknown>).input_tokens);
    if (prompt !== null && prompt > 0 && ts >= scan.assist.promptAt) {
      scan.assist.promptContext = prompt;
      scan.assist.promptAt = ts;
    }
    // R1：同一条消息的流式分片只算一次。
    if (id) {
      if (scan.assist.seen.has(id)) return;
      scan.assist.seen.add(id);
    }
    const uu = u as Record<string, unknown>;
    scan.assist.input += TextTallyRules.of().num(uu.input_tokens) ?? 0;
    scan.assist.output += TextTallyRules.of().num(uu.output_tokens) ?? 0;
    scan.assist.cacheRead += TextTallyRules.of().num(uu.cache_read_input_tokens) ?? 0;
    scan.assist.cacheWrite += TextTallyRules.of().num(uu.cache_creation_input_tokens) ?? 0;
    scan.assist.turns += 1;
  }

  // result 行：整轮的最终依据，出现后以此为准。
  consumeResultLine(scan: Scan, o: Record<string, unknown>, ts: string): void {
    const u = o.usage;
    const uu = u && typeof u === "object" ? (u as Record<string, unknown>) : {};
    const models = ModelUsageRules.of().modelsOf(o.modelUsage);
    // 仅将主模型键作为身份证据；modelUsage 的其余键可能属于辅助模型，全部收集会造成误判。
    const model = Object.keys(models)[0] ?? scan.assist.model;
    LogScanModel.of().noteObserved(scan, model);
    // R2：出现 result 行时以其为唯一依据。
    scan.result = {
      input: TextTallyRules.of().num(uu.input_tokens) ?? 0,
      output: TextTallyRules.of().num(uu.output_tokens) ?? 0,
      cacheRead: TextTallyRules.of().num(uu.cache_read_input_tokens) ?? 0,
      cacheWrite: TextTallyRules.of().num(uu.cache_creation_input_tokens) ?? 0,
      costUsd: TextTallyRules.of().num(o.total_cost_usd),
      durationMs: TextTallyRules.of().num(o.duration_ms),
      numTurns: TextTallyRules.of().num(o.num_turns),
      contextUsed: ModelUsageRules.of().contextUsedOf(o._meta),
      at: ts || scan.assist.contextAt,
      model,
      models,
    };
  }

  // 消费日志里的一行；筛选、解析、按行类型分流三步各自独立。
  consumeLine(line: string, scan: Scan): void {
    if (line.length < 8 || line.charCodeAt(0) !== 0x7b) return;
    if (!LogScanModel.of().looksInteresting(line)) return;
    let o: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object") return;
      o = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const ts = TextTallyRules.of().str(o.__timestamp);
    if (ts) scan.lastTs = ts;

    const type = TextTallyRules.of().str(o.type);
    if (type === "system") {
      // 仅取 init 行的顶层 model（会话实际模型的最早回报）；其余 system 子类型不参与用量解析。
      if (TextTallyRules.of().str(o.subtype) === "init") {
        LogScanModel.of().noteObserved(scan, o.model);
      }
      return;
    }
    if (type === "assistant") {
      LogScanModel.of().consumeAssistantLine(scan, o, ts);
      return;
    }
    // `type=user` 的 `content` 含工具输出，计入上下文估算。
    if (type === "user") {
      const msg = o.message;
      if (msg && typeof msg === "object") TextTallyRules.of().tallyMessage(scan.assist.ctxChars, msg);
      return;
    }
    if (type === "result") LogScanModel.of().consumeResultLine(scan, o, ts);
  }

  // 仅当末尾残行可完整解析时才消费；半行留待下一次追加，不遗漏数据、不重复计数。
  consumeTail(scan: Scan): void {
    const tail = scan.rest.toString("utf8").trim();
    if (!tail.startsWith("{") || !tail.endsWith("}")) return;
    try {
      JSON.parse(tail);
    } catch {
      return;
    }
    LogScanModel.of().consumeLine(tail, scan);
    scan.rest = Buffer.alloc(0);
  }

  // 清空按文件缓存的扫描进度，供测试与诊断使用。
  clearScanCache(): void {
    state.scans.clear();
  }

  scanLog(file: string): Scan | null {
    /*
     * 这里直接 stat，不走缓存：日志由工作进程在另一个进程里追加，
     * 缓存文件大小会让“刚写入的行”无法读取，表现为用量长时间不增长。
     * 单次 stat 的开销由增量扫描分摊。
     */
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      return null;
    }
    let scan = state.scans.get(file);
    // 文件被截断或路径变化时重新扫描，不沿用旧累加值。
    if (!scan || size < scan.offset) {
      scan = LogScanModel.of().newScan();
      state.scans.set(file, scan);
      if (state.scans.size > LIMITS.scanCacheMax) state.scans.clear();
    }
    if (size === scan.offset && scan.rest.length === 0) return scan;

    let handle: number | null = null;
    try {
      handle = openSync(file, "r");
      const buf = Buffer.alloc(Math.max(0, size - scan.offset));
      let read = 0;
      try {
        read = buf.length > 0 ? readSync(handle, buf, 0, buf.length, scan.offset) : 0;
      } finally {
        closeSync(handle);
        handle = null;
      }
      scan.offset += read;
      const merged = scan.rest.length ? Buffer.concat([scan.rest, buf.subarray(0, read)]) : buf.subarray(0, read);
      const nl = merged.lastIndexOf(0x0a);
      if (nl < 0) {
        scan.rest = Buffer.from(merged);
        LogScanModel.of().consumeTail(scan);
        return scan;
      }
      const text = merged.subarray(0, nl).toString("utf8");
      scan.rest = Buffer.from(merged.subarray(nl + 1));
      for (const line of text.split("\n")) LogScanModel.of().consumeLine(line, scan);
      LogScanModel.of().consumeTail(scan);
      return scan;
    } catch {
      if (handle !== null) {
        try {
          closeSync(handle);
        } catch {
          // 已关闭
        }
      }
      return scan;
    }
  }
}
