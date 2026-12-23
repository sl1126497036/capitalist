// 监工上下文重载入口：按顺序调用契约解析 → 需求比对 → 违规检测。
// 只写 `.capitalist/reload/` 与复验单，不修改 state、不改动守卫；派单与推进只在 loop 的 step 里发生。
// 看板：开始写 `active.json`、结束删除，残留超 `reloadStaleMs` 视为失效；自动重载按 `capitalist-ctx.json` 的超限判定经由同一条链路。

import {HostDetectGateway} from "../../adapter/agent/HostDetectGateway";
import {ReloadPathsModel} from "../../model/context/ReloadPathsModel";
import {TextTallyRules} from "../../model/rules/TextTallyRules";
import {existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";


import {AgentRegistry} from "../../adapter/agent/AgentRegistry";
import {LIMITS as GUARD_LIMITS, Limits} from "../../model/guard/Limits";
import type {Policy} from "../../model/policy/PolicyModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {SupervisorRecordModel} from "../../model/record/SupervisorRecordModel";
import {WorkersModel} from "../../model/record/WorkersModel";
import {TextUtils} from "../../kernel/util/TextUtils";
import {LogScanModel} from "../../model/usage/LogScanModel";
import {SupervisorModelService} from "../judge/SupervisorModelService";
import {UsageService} from "../usage/UsageService";
import {ReloadCompareService} from "./ReloadCompareService";
import {ReloadContractService, LIMITS as RELOADCONTRACT_LIMITS} from "./ReloadContractService";


// 本文件的阈值。调参仅在此处修改。
export const LIMITS = Object.freeze({
  // 上下文已用占生效上限的比例达到该值即自动重载。
  capitalistCtxReloadRatio: 0.85,
  // 已用量低于阈值不触发重载，避免短会话误判。
  capitalistCtxMinUsed: 60_000,
  /**
   * 判为宿主内压缩的降幅：后一次数值不超过前一次的一半。
   * 宿主 stream-json 不上报压缩事件，只能按数值回落幅度推断；上下文大幅回落仅发生在压缩或换会话时。
   */
  ctxCompactDropRatio: 0.5,
  /**
   * 监工对话单轮注入的历史上限（token）。
   * 与自动重载（按上下文占比触发）并列：此处在每轮对话前按会话记录体量换代，超限即创建新会话 id
   * （`capitalist-chat-w<ws>-c<gen>`），为下一轮注入量设定上界。换代仅裁剪历史，不写快照、不改动派单队列。
   * token 估算使用 {@link estimateSessionContextTokens}（带 size/mtime 缓存）；估算不可用时按会话文件字节数判断。
   */
  capitalistChatTurnTokenCap: 600_000,
  // 回落上限（字节）：token 估算不可用时按会话记录文件的字节数判断。
  capitalistChatTurnCharCap: 600_000,
});


/*
 * 监工对话上下文数值由 board 从 stream-json result 行提取，落到 `.capitalist/reload/capitalist-ctx.json`。
 * 看板与主循环分属不同进程，判据经磁盘共享；主循环每轮读取，超阈值即触发重载。
 */

// 本模块的可变状态。模块外不可见。


// 快照阶段的产物：快照本体、压缩后字数，以及这一轮是否真的压缩过。
export interface ReloadStage {
  snap: ReturnType<ReloadCompareService["buildReloadSnapshot"]>;
  afterChars: number;
  doCompress: boolean;
}

// 重载开始时的基线：代次、时间、触发来源，以及换会话前的上下文数值与旧会话 id。
export interface ReloadBase {
  prev: ReturnType<ReloadContractService["readSessionRecord"]>;
  gen: number;
  startedAt: string;
  trigger: string;
  ctxBefore: ReturnType<SupervisorContextService["readSupervisorContext"]>;
  prevSessionId: string;
  limitBefore: number;
}

// 一次上下文采样的原始数值：宿主上报多少即填入多少，窗口校正在记录时进行。
export interface ContextSample {
  used: number;
  window: number;
  model?: string;
  estimate?: boolean;
}

// 监工对话上下文的最近一次数值。
export interface SupervisorContextRecord {
  // 上下文已用 token
  used: number;
  // 上下文窗口 token（宿主未上报时为 0）
  window: number;
  // used / window（window 缺失时为 0）
  ratio: number;
  at: string;
  // 数值属于哪一代监工会话；重载换代后旧数值不可再作为判据。
  gen: number;
  // 数值的模型名（宿主 modelUsage 的键）；未上报时为空。
  model: string;
  // 已用是否为估算值：宿主无 contextUsed 时按会话消息文本折算
  estimate: boolean;
}


/**
 * 按宿主会话记录估算监工对话的上下文已用 token。
 * 宿主 stream-json 不报 contextUsed；会话记录（`<配置目录>/projects/<项目>/<会话 id>.jsonl`）存有本会话全部消息与工具结果，
 * 按与工作进程同一条 {@link estimateContextTokens} 折算：中文 3 字符/token、其余 4 字符/token。
 * 无可估算记录时返回 null，由调用方按“未上报”处理。
 */
interface SessionEstimate {
  size: number;
  mtime_ms: number;
  tokens: number;
}


/**
 * 看板中“监工上下文”一格的视图（GET /api/supervisor 的 `context`）。
 * 仅反映监工自身对话的用量与上限，与工作进程的上下文分开；上限按 {@link effectiveSupervisorContextLimit} 算。
 * 重载换代后旧数值不作为当前值，显示为空并给出原因。
 */
export interface SupervisorContextView {
  used: number | null;
  // 已用是否为估算值（界面加 `≈`）
  estimate: boolean;
  // 已用是否超过生效上限（`used` 已夹到 `limit`）
  over: boolean;
  // 模型窗口（原始数值；未提供为 null）
  window: number | null;
  // 生效上限：min(配置, 模型窗口)
  limit: number | null;
  // 监工配置值（0 = 未配置，只按模型窗口）
  config_limit: number;
  ratio: number | null;
  threshold: number;
  model: string;
  at: string;
  source: "supervisor_session" | "none";
  reason: string;
}


// 自动重载的判定结果。
export interface SupervisorCtxCheck {
  hit: boolean;
  reason: string;
  record: SupervisorContextRecord | null;
}


// `capitalist reload` 的入参。
export interface ReloadOptions {
  // 使“监工重载中”多停留几秒，便于人工或脚本观察重载状态；0 表示不停留。
  holdSec?: number;
  out?: (s: string) => void;
  // 触发来源：manual（默认）| context_overflow（上下文超限自动重载）。写入事件与 active 标记。
  trigger?: string;
  // 是否生成压缩简报（默认 false）。压缩由宿主调度，本模块只在宿主压缩后用 `context_compacted` 事件同步状态。
  compress?: boolean;
}


// 一次重载的结论，CLI 直接据此打印。
export interface ReloadSummary {
  gen: number;
  snapshot: string;
  context: string;
  resume: string;
  session_id: string;
  before_chars: number;
  after_chars: number;
  events_total: number;
  events_dropped: number;
  items: number;
  skip: number;
  reverify: number;
  pending: number;
}

export class SupervisorContextService {
  private static instance: SupervisorContextService | null = null;

  // 会话文件体积估算缓存，按文件路径与 mtime 命中。
  private readonly sessionEstCache = new Map<string, SessionEstimate>();

  static of(): SupervisorContextService {
    return (SupervisorContextService.instance ??= new SupervisorContextService());
  }

  /**
   * 相邻两次上下文数值是否构成一次压缩。
   * 调用方校验同一会话与数值规则，本函数仅判断数值：空数值与非正数不计为压缩。
   */
  ctxDropIsCompaction(
    before: number | null | undefined,
    after: number | null | undefined,
  ): boolean {
    const b = Number(before);
    const a = Number(after);
    if (!Number.isFinite(b) || !Number.isFinite(a) || b <= 0 || a <= 0) return false;
    return a <= b * LIMITS.ctxCompactDropRatio;
  }

  private supervisorCtxPath(root: string): string {
    return join(ReloadPathsModel.of().reloadDir(root), "capitalist-ctx.json");
  }

  // 在宿主配置目录的 projects 目录下找会话最新的一份记录。
  private hostSessionFile(sessionId: string): string {
    let best = "";
    let bestMtime = -1;
    for (const d of HostDetectGateway.of().dirs()) {
      const base = join(homedir(), d.dir, "projects");
      if (!existsSync(base)) continue;
      let projects: string[] = [];
      try {
        projects = readdirSync(base, {withFileTypes: true})
          .filter((x) => x.isDirectory())
          .map((x) => x.name);
      } catch {
        continue;
      }
      for (const p of projects) {
        const file = join(base, p, `${sessionId}.jsonl`);
        try {
          const st = statSync(file);
          if (st.isFile() && st.mtimeMs >= bestMtime) {
            best = file;
            bestMtime = st.mtimeMs;
          }
        } catch {
          // 该目录无该代会话：继续查找
        }
      }
    }
    return best;
  }

  estimateSessionContextTokens(sessionId: string): number | null {
    const id = String(sessionId || "").trim();
    if (!id) return null;
    const file = this.hostSessionFile(id);
    if (!file) return null;
    let size = 0;
    let mtime = 0;
    try {
      const st = statSync(file);
      size = st.size;
      mtime = st.mtimeMs;
    } catch {
      return null;
    }
    const cached = this.sessionEstCache.get(file);
    if (cached && cached.size === size && cached.mtime_ms === mtime) return cached.tokens || null;
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return null;
    }
    const acc = TextTallyRules.of().newTextTally();
    for (const line of text.split("\n")) {
      const s = line.trim();
      if (!s.startsWith("{")) continue;
      try {
        const o = JSON.parse(s) as Record<string, unknown>;
        if (o && o.type === "message") TextTallyRules.of().tallyMessage(acc, o);
      } catch {
        // 跳过末尾半行，避免解析不完整的记录
      }
    }
    const tokens = TextTallyRules.of().estimateContextTokens(acc);
    if (this.sessionEstCache.size > 32) this.sessionEstCache.clear();
    this.sessionEstCache.set(file, {size, mtime_ms: mtime, tokens});
    return tokens > 0 ? tokens : null;
  }

  /**
   * 记录监工对话上下文的最近一次数值（board 在每轮 capitalist-chat 结束后调用）。
   * 数值缺失（used <= 0）时不写入，与 usage.ts 规则一致。`estimate` 标记估算规则：宿主未报 contextUsed 时由
   * {@link estimateSessionContextTokens} 估算，界面加 `≈`；宿主真实数值一律为 false。
   */
  recordSupervisorContext(root: string, sample: ContextSample): SupervisorContextRecord | null {
    const {used, window, model = "", estimate = false} = sample;
    const u = Number(used);
    if (!Number.isFinite(u) || u <= 0) return null;
    // 压缩无事件可依，按相邻两次数值比较；须同代、同规则。换代归 reload 事件，估算值与真实数值互换不构成压缩。
    const prev = this.readSupervisorContext(root);
    // 窗口在写入前按默认表校正，避免各调用方重复换算；宿主对未收录模型仅上报 300k 占位值。
    const w = Limits.of().resolveContextWindow(String(model || "").trim(), Number(window)) ?? 0;
    const rec: SupervisorContextRecord = {
      used: Math.round(u),
      window: Math.round(w),
      ratio: w > 0 ? u / w : 0,
      at: new Date().toISOString(),
      gen: ReloadContractService.of().currentSupervisorGen(root),
      model: String(model || "").trim(),
      estimate: Boolean(estimate),
    };
    try {
      mkdirSync(ReloadPathsModel.of().reloadDir(root), {recursive: true});
      JsonFileUtils.of().writeJson(this.supervisorCtxPath(root), rec);
    } catch {
      return rec;
    }
    if (
      prev &&
      prev.gen === rec.gen &&
      prev.estimate === rec.estimate &&
      this.ctxDropIsCompaction(prev.used, rec.used)
    ) {
      // 来源 inferred 表示按数值降幅推断，与 reload 区分；窗口缺失时才扫描日志借用其他数值。
      const limitWindow = rec.window > 0 ? rec.window : this.supervisorContextModelWindow(root, rec);
      LedgerModel.of().recordEvent(root, "context_compacted", {
        scope: "capitalist",
        session: ReloadContractService.of().reloadSessionId(root),
        before_used: prev.used,
        after_used: rec.used,
        limit: this.effectiveSupervisorContextLimit(this.supervisorContextConfigLimit(root), limitWindow),
        source: "inferred",
        gen: rec.gen,
      });
    }
    return rec;
  }

  // 读取监工对话上下文的最近一次数值；无则返回 null。
  readSupervisorContext(root: string): SupervisorContextRecord | null {
    const r = JsonFileUtils.of().readJson<SupervisorContextRecord | null>(this.supervisorCtxPath(root), null);
    if (!r || !Number.isFinite(Number(r.used)) || Number(r.used) <= 0) return null;
    return {
      used: Math.round(Number(r.used)),
      window: Number.isFinite(Number(r.window)) && Number(r.window) > 0 ? Math.round(Number(r.window)) : 0,
      ratio: Number.isFinite(Number(r.ratio)) ? Number(r.ratio) : 0,
      at: String(r.at ?? ""),
      gen: Number.isFinite(Number(r.gen)) ? Number(r.gen) : 0,
      model: String(r.model ?? ""),
      estimate: Boolean(r.estimate),
    };
  }

  /**
   * 监工配置的上下文上限（supervisor.json 的 `supervisor_context_limit`）。
   *
   * 未配置时取 {@link DEFAULT_SUPERVISOR_CONTEXT_LIMIT}；显式写入 0 表示“仅按模型窗口”。
   * 返回值 0 表示“未配置上限”。
   */
  supervisorContextConfigLimit(root: string): number {
    const raw = SupervisorRecordModel.of().loadSupervisor(root)?.supervisor_context_limit;
    if (raw === undefined || raw === null) return GUARD_LIMITS.defaultSupervisorContextLimit;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  }

  /**
   * 当前监工对话使用的模型。
   *
   * 顺序：面板或启动参数显式指定的 `supervisor_model` → 最近一次监工会话上报模型 →
   * 宿主策略解析出的默认模型。不能回退到工作进程：工作进程模型属于派单执行层，
   * 回退会让监工上下文窗口的展示和校验错用工作进程模型。
   */
  supervisorContextModel(root: string, rec: SupervisorContextRecord | null = this.readSupervisorContext(root)): string {
    const configured = String(SupervisorRecordModel.of().loadSupervisor(root)?.supervisor_model ?? "").trim();
    if (configured) return configured;
    if (rec?.model) return rec.model;
    return SupervisorModelService.of().supervisorModelEffective(root);
  }

  /**
   * 当前监工模型的上下文窗口（生效值，经 {@link resolveContextWindow}）。
   *
   * 取窗口的顺序：监工自身上报值、同模型工作进程上报值、模型默认表。只有模型名一致时
   * 才能借用工作进程数值；模型未知时不拿其他工作进程的窗口兜底，避免把派单模型的窗口
   * 当成监工窗口。均不可用时返回 0，界面仅显示已用。
   *
   * 工作进程数值的 `context_window` 已在 usage.ts 校正；`capitalist-ctx.json` 可能存有
   * 升级前的宿主原值 300k，此处再校正一次。
   */
  supervisorContextModelWindow(
    root: string,
    rec: SupervisorContextRecord | null = this.readSupervisorContext(root),
    model = this.supervisorContextModel(root, rec),
  ): number {
    if (model) {
      const sameWorkerWindow = WorkersModel.of().listWorkers(root)
        .map((worker) => UsageService.of().workerUsageRow(worker))
        .find((usage) => usage.model === model && usage.context_window !== null && usage.context_window > 0);
      if (sameWorkerWindow?.context_window) return sameWorkerWindow.context_window;
    }
    if (rec?.window && (!rec.model || !model || rec.model === model)) {
      return Limits.of().resolveContextWindow(model || rec.model, rec.window) ?? 0;
    }
    if (model) return Limits.of().resolveContextWindow(model, null) ?? 0;
    return 0;
  }

  // 生效上限 = min(配置值, 模型实际上限)；两者均缺时为 0，界面仅显示已用。
  effectiveSupervisorContextLimit(configLimit: number, modelWindow: number, chosen?: number | null): number {
    // 面板显式选择的窗口优先采用，不再与模型窗口取较小值；宿主对未收录模型仅上报 300000，取较小值会压低选定值。
    const pick = Number(chosen);
    if (Number.isFinite(pick) && pick > 0) return Math.round(pick);
    const cfg = Number.isFinite(configLimit) && configLimit > 0 ? Math.round(configLimit) : 0;
    const win = Number.isFinite(modelWindow) && modelWindow > 0 ? Math.round(modelWindow) : 0;
    if (cfg > 0 && win > 0) return Math.min(cfg, win);
    return cfg || win || 0;
  }

  buildSupervisorContextView(root: string): SupervisorContextView {
    const rec = this.readSupervisorContext(root);
    const gen = ReloadContractService.of().currentSupervisorGen(root);
    const configLimit = this.supervisorContextConfigLimit(root);
    const model = this.supervisorContextModel(root, rec);
    const window = this.supervisorContextModelWindow(root, rec, model);
    const limit = this.effectiveSupervisorContextLimit(configLimit, window, Limits.of().readCtxWindowChosen(root, "supervisor"));
    const fresh = Boolean(rec && rec.gen === gen);
    const rawUsed = fresh ? rec?.used ?? null : null;
    // 已用值夹到生效上限，避免估算值超出窗口显示为“1.2M / 600k”；夹取后保留 `over` 供界面标记超限。
    const over = rawUsed !== null && limit > 0 && rawUsed > limit;
    const used = rawUsed !== null && limit > 0 ? Math.min(rawUsed, limit) : rawUsed;
    const ratio = used !== null && limit > 0 ? used / limit : null;
    let reason = "";
    if (!rec) reason = "尚未与监工对话：无会话上下文数值";
    else if (!fresh) reason = "上下文刚优化过，等待新会话的数值";
    else if (!limit) reason = "无可用的上下文上限（模型未上报窗口，也未配置）";
    return {
      used,
      estimate: Boolean(fresh && rec?.estimate),
      over,
      window: window > 0 ? window : null,
      limit: limit > 0 ? limit : null,
      config_limit: configLimit,
      ratio,
      threshold: LIMITS.capitalistCtxReloadRatio,
      model,
      at: fresh ? rec?.at ?? "" : "",
      source: fresh ? "supervisor_session" : "none",
      reason,
    };
  }

  /**
   * 是否应该自动重载。
   * 四个条件同时成立方为超限：有真实数值、数值属于当前会话代次、占比达到 {@link LIMITS.capitalistCtxReloadRatio}
   * （分母为 min(配置, 模型窗口)）、已用量不低于 {@link LIMITS.capitalistCtxMinUsed}；已有重载进行中不重复触发。
   * 数值须属于当前代次：重载仅换会话 id，不清上一代数值，不校验代次将在重载后按旧数值再次触发。
   */
  shouldAutoReload(root: string): SupervisorCtxCheck {
    const rec = this.readSupervisorContext(root);
    if (!rec) return {hit: false, reason: "无上下文数值", record: null};
    if (ReloadContractService.of().reloadStatus(root).active) return {
      hit: false,
      reason: "重载已在进行中",
      record: rec
    };
    const gen = ReloadContractService.of().currentSupervisorGen(root);
    if (rec.gen !== gen) {
      return {hit: false, reason: `数值是第 ${rec.gen} 代会话的，当前已是第 ${gen} 代`, record: rec};
    }
    if (rec.used < LIMITS.capitalistCtxMinUsed) {
      return {hit: false, reason: `已用 ${rec.used} token，未达下限 ${LIMITS.capitalistCtxMinUsed}`, record: rec};
    }
    const configLimit = this.supervisorContextConfigLimit(root);
    const window = this.supervisorContextModelWindow(root, rec);
    const limit = this.effectiveSupervisorContextLimit(configLimit, window, Limits.of().readCtxWindowChosen(root, "supervisor"));
    if (!limit) {
      return {hit: false, reason: "无可用的上下文上限（模型未上报窗口，也未配置）", record: rec};
    }
    // 分母与显示同源；已用值夹到上限，超限时占比按 100% 计算，理由中不写入超过分母的数值。
    const used = Math.min(rec.used, limit);
    const ratio = used / limit;
    if (ratio < LIMITS.capitalistCtxReloadRatio) {
      return {
        hit: false,
        reason: `占比 ${(ratio * 100).toFixed(1)}%，未达阈值 ${(LIMITS.capitalistCtxReloadRatio * 100).toFixed(0)}%（上限 ${limit} token）`,
        record: rec,
      };
    }
    return {
      hit: true,
      reason:
        `上下文已用 ${used} token / 上限 ${limit} token` +
        `（配置 ${configLimit || "未配置"}｜模型 ${window || "未上报"}，占比 ${(ratio * 100).toFixed(1)}%）`,
      record: rec,
    };
  }

  // 轻量换代线（token）：supervisor 窗口 × GUARD_LIMITS.turnCapRatio，未配置时回退 default 与内置 600k（默认 480k）。
  // 调度层 brain_cap 共用同一窗口与比例（见 BrainLaneService.capOf）；本线低于完整自动重载线（0.85 且占用 ≥ 60k）：
  // 轻量换代只换会话 id 并折叠旧代，不写快照、不动派单队列。
  private supervisorChatCapOf(root: string): number {
    const want = Limits.of().readCtxWindow(root, "supervisor");
    return Math.floor(want * GUARD_LIMITS.turnCapRatio);
  }

  /**
   * 监工对话单轮所用的会话 id。
   * 未超上限沿用当前会话（`reloadSessionId`）；超限则换代：gen + 1，写入 `session.json`，
   * 落一条 `context_compacted` 事件（`source: "turn_cap"`），新会话从空上下文开始。
   * 换代只换会话 id，不写快照、不动派单队列；完整重载由 {@link beginReload} 负责。
   * 写盘失败时沿用旧会话并放弃裁剪。
   */
  supervisorChatTurnSessionId(root: string): string {
    const id = ReloadContractService.of().reloadSessionId(root);
    const tokens = this.estimateSessionContextTokens(id);
    let chars = 0;
    const file = this.hostSessionFile(id);
    if (file) {
      try {
        chars = statSync(file).size;
      } catch {
        chars = 0;
      }
    }
    const cap = this.supervisorChatCapOf(root);
    const over = tokens !== null ? tokens > cap : chars > LIMITS.capitalistChatTurnCharCap;
    if (!over) return id;

    const prev = ReloadContractService.of().readSessionRecord(root);
    const gen = Math.max(0, Number(prev?.gen ?? 0)) + 1;
    // 会话 id 由 rotateChatSession 统一构造，代次与工作区标识随其生成。
    let next = "";
    try {
      next = ReloadContractService.of().rotateChatSession(root, "gen", {briefChars: Number(prev?.brief_chars ?? 0)}).session_id;
    } catch {
      return id;
    }
    LedgerModel.of().recordEvent(root, "context_compacted", {
      scope: "capitalist",
      session: id,
      next_session: next,
      before_used: tokens ?? null,
      after_used: null,
      limit: tokens !== null ? cap : LIMITS.capitalistChatTurnCharCap,
      source: "turn_cap",
      trigger: "turn_cap",
      gen_from: Number(prev?.gen ?? 0),
      gen_to: gen,
    });
    return next;
  }

  // 已有重载在进行中时直接拒绝：并发的两次重载会互相覆盖快照与游标。
  private assertNoActiveReload(root: string): void {
    const running = ReloadContractService.of().reloadStatus(root);
    if (!running.active) return;
    throw new Error(
      `已有重载在进行中（第 ${running.gen} 次，当前进度 ${running.phase}，已 ${running.age_sec} 秒）。待其结束后再执行重载。` +
      `进程若已退出，${Math.round(RELOADCONTRACT_LIMITS.reloadStaleMs / 60000)} 分钟后标记自动失效。`,
    );
  }

  // 重载的代次与重载前数值：必须在换 session.json 之前取，否则读到的已经是新会话。
  private reloadBaseOf(root: string, opts: ReloadOptions): ReloadBase {
    const prev = ReloadContractService.of().readSessionRecord(root);
    const gen = Number(prev?.gen ?? 0) + 1;
    const startedAt = new Date().toISOString();
    const trigger = String(opts.trigger ?? "manual");
    /*
     * 重载前的数值与被替换的会话 id：压缩事件须写明“从哪条会话、多少占用”开始。
     * 这两份必须在换 session.json 之前取，否则读到的已经是新会话。
     */
    const ctxBefore = this.readSupervisorContext(root);
    // 无记录时先由 reloadSessionId 建立基线会话，压缩事件才有起点。
    const prevSessionId = String(prev?.session_id ?? "").trim() || ReloadContractService.of().reloadSessionId(root);
    const limitBefore = this.effectiveSupervisorContextLimit(
      this.supervisorContextConfigLimit(root),
      this.supervisorContextModelWindow(root, ctxBefore),
    );
    return {prev, gen, startedAt, trigger, ctxBefore, prevSessionId, limitBefore};
  }

  // 快照与可选压缩：压缩简报默认不生成；不压缩时 after_chars 记为 before_chars，避免写入 0 被误读为上下文已清空。
  private writeSnapshotPhase(
    root: string,
    policy: Policy,
    base: { gen: number; startedAt: string; trigger: string },
    doCompress: boolean,
  ): { snap: ReturnType<ReloadCompareService["buildReloadSnapshot"]>; afterChars: number } {
    const {gen, startedAt, trigger} = base;
    mkdirSync(ReloadPathsModel.of().historyDir(root), {recursive: true});
    ReloadContractService.of().writeActiveMarker(root, {gen, phase: "snapshot", startedAt, trigger});

    // 1. 快照
    const snap = ReloadCompareService.of().buildReloadSnapshot(root, policy, gen);

    let afterChars = snap.metrics.before_chars;
    if (doCompress) {
      ReloadContractService.of().writeActiveMarker(root, {gen, phase: "compress", startedAt, trigger});
      const ctx = ReloadCompareService.of().buildReloadContext(snap);
      afterChars = ctx.chars;
      writeFileSync(ReloadPathsModel.of().contextPath(root), `${ctx.text}\n`, "utf8");
    }
    snap.metrics.after_chars = afterChars;
    JsonFileUtils.of().writeJson(ReloadPathsModel.of().snapshotPath(root), snap);
    // 历史副本：重载可用于复盘。文件名带 gen 与时间，不覆盖上一代。
    JsonFileUtils.of().writeJson(join(ReloadPathsModel.of().historyDir(root), `gen-${gen}-${startedAt.replace(/[:.]/g, "-")}.json`), snap);
    return {snap, afterChars};
  }

  // 压缩事件的账目：新旧会话与占用均须写明，复盘才能对上。
  private recordReloadCompaction(root: string, base: ReloadBase, nextSession: string): void {
    const {prev, trigger, ctxBefore, prevSessionId, limitBefore, gen} = base;
    LedgerModel.of().recordEvent(root, "context_compacted", {
      scope: "capitalist",
      session: prevSessionId,
      next_session: nextSession,
      before_used: ctxBefore?.used ?? null,
      after_used: null,
      limit: limitBefore,
      source: "reload",
      trigger,
      gen_from: Number(prev?.gen ?? 0),
      gen_to: gen,
    });
  }

  // 一行重载结果：节点数、压缩前后字数、三种去向的数量。
  private reportReload(
    out: (s: string) => void,
    base: ReloadBase,
    stage: ReloadStage,
    plan: ReturnType<ReloadCompareService["buildResumePlan"]>,
  ): void {
    const {snap, afterChars, doCompress} = stage;
    const {gen} = base;
    const dropped = snap.metrics.events_dropped;
    out(
      `[监工] 第 ${gen} 次重载完成：快照 ${snap.items.length} 个节点｜` +
      `${doCompress ? `上下文 ${snap.metrics.before_chars} 至 ${afterChars} 字（移除 ${dropped} 条状态检查与已完成明细）` : "未压缩（交由宿主）"}｜` +
      `不重派 ${plan.skip.length}｜待复验 ${plan.reverify.length}｜继续 ${plan.pending.length}`,
    );
  }

  // 收尾：撤掉“重载进行中”标记。删除失败不判重载失败：此时快照、压缩、换会话均已保存。
  private finishReloadMarker(root: string, gen: number, startedAt: string, trigger: string): void {
    try {
      rmSync(ReloadPathsModel.of().activePath(root), {force: true});
      return;
    } catch {
      // 落盘均已完成，删除标记失败不算重载失败。
    }
    try {
      // 删除标记失败时改写终态 `done`，`reloadStatus` 视同已结束，不依赖删除成功。
      ReloadContractService.of().writeActiveMarker(root, {gen, phase: "done", startedAt, trigger});
    } catch {
      // 标记也无法写入时留给 stale 超时清理。
    }
  }

  /**
   * 执行一次重载。
   * 顺序不可调换：先保存快照 -> 压缩 -> 换会话 -> 写恢复计划。任一步失败保留 active 标记，由 {@link reloadStatus} 超时清理。
   * @throws 已有重载进行中时抛出（并发重载会互相覆盖快照）。
   */
  async beginReload(root: string, policy: Policy, opts: ReloadOptions = {}): Promise<ReloadSummary> {
    const out = opts.out ?? ((s: string) => process.stdout.write(`${s}\n`));
    this.assertNoActiveReload(root);

    const base = this.reloadBaseOf(root, opts);
    const doCompress = opts.compress === true;
    const {snap, afterChars} = this.writeSnapshotPhase(root, policy, base, doCompress);
    return this.settleReload(root, base, {snap, afterChars, doCompress}, out);
  }

  // 换会话、写恢复计划、记两次账、收尾标记，最后拼出返回值。
  private settleReload(root: string, base: ReloadBase, stage: ReloadStage, out: (s: string) => void): ReloadSummary {
    const {snap, afterChars, doCompress} = stage;
    const {gen, startedAt, trigger} = base;
    // 换 id 即换上下文，旧会话不再被读取；代次与工作区标识由 rotateChatSession 统一生成。
    const session = ReloadContractService.of().rotateChatSession(root, "reload", {
      briefChars: afterChars,
      at: startedAt
    });

    const plan = ReloadCompareService.of().buildResumePlan(snap);
    JsonFileUtils.of().writeJson(ReloadPathsModel.of().resumePath(root), plan);
    ReloadContractService.of().writeActiveMarker(root, {gen, phase: "resume", startedAt, trigger});

    this.finishReloadMarker(root, gen, startedAt, trigger);
    LedgerModel.of().recordEvent(root, "supervisor_reload", {
      gen,
      trigger,
      items: snap.items.length,
      skip: plan.skip.length,
      reverify: plan.reverify.length,
      pending: plan.pending.length,
      before_chars: snap.metrics.before_chars,
      after_chars: afterChars,
      dropped_events: snap.metrics.events_dropped,
      session_id: session.session_id,
    });
    // 仅真正压缩时记 `context_compacted`（source=reload）：新会话无数值，`after_used` 保留 null。
    if (doCompress) this.recordReloadCompaction(root, base, session.session_id);
    this.reportReload(out, base, stage, plan);
    return {
      gen,
      snapshot: ReloadPathsModel.of().snapshotPath(root),
      context: ReloadPathsModel.of().contextPath(root),
      resume: ReloadPathsModel.of().resumePath(root),
      session_id: session.session_id,
      before_chars: snap.metrics.before_chars,
      after_chars: afterChars,
      events_total: snap.metrics.events_total,
      events_dropped: snap.metrics.events_dropped,
      items: snap.items.length,
      skip: plan.skip.length,
      reverify: plan.reverify.length,
      pending: plan.pending.length,
    };
  }

}
