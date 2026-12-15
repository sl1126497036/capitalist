/** 按派单派生会话基名，决定工作进程续接哪条 AI 会话：每条派单对应一条会话——不同派单不共享上下文，
 *  同一派单的重开、追加与重派续接原会话。上下文占用超过窗口比例时换代；同一会话同时仅允许一个进程续接；
 *  action 指纹仅作记录、不参与换代判定。 */

import {LaneStateService} from "./LaneStateService";
import {createHash, randomUUID} from "node:crypto";
import {existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";


import {AgentRegistry} from "../../adapter/agent/AgentRegistry";
import {FoldService} from "../context/FoldService";
import {LedgerModel} from "../../model/record/LedgerModel";
import {sessions} from "../../model/record/PathLayoutModel";
import {Limits} from "../../model/guard/Limits";
import {DispatchReadsModel, type Dispatch} from "../../model/record/DispatchReadsModel";
import type {WorkerRecord} from "../../model/record/WorkersModel";
import type {WorkerSession} from "../../adapter/agent/ContractGateway";


// 会话记录：一条会话一代，更换只改 `current`。

// 本文件的阈值。调参仅在此处修改。
const LIMITS = Object.freeze({
  // 上下文的更换会话阈值：占窗口的比例。
  ctxRatio: 0.5,
  // 无法获取窗口时的回退上限（常见窗口 300k，取一半）。
  ctxFallbackLimit: 150_000,
  // 占用未知时同一代最多续接几次，超过则换代。
  ctxUnknownMaxResume: 2,
  // 会话可复用的最长时间窗：距上次更新超过时间窗即换代，避免久置会话续接时重发大段历史。
  ctxMaxAgeMs: 3600_000,
  // 生成唯一会话 id 时查重冲突的重试上限；UUID 重名概率极低，一旦冲突则抛出异常，不静默复用。
  idRetryMax: 5,
});


export interface LaneState {
  // 会话基名，例如 `capitalist-u6-main`、`capitalist-u6-ui`。
  base: string;
  // 当前使用的会话 id（宿主会话 UUID）。
  current: string;
  // 第几代，从 0 起（0 表示基名本身）。
  gen: number;
  // 上一次写入本代的 action 指纹。
  sig: string;
  // 上一次观测到的上下文占用（token）。
  ctx_used: number | null;
  // 模型的上下文窗口（写入时已按默认表校正）。
  ctx_window: number | null;
  // 上一次数值对应的模型名，用于校正占位窗口值。
  ctx_model?: string;
  /** 当前代已续接次数；`ctx_used` 为 null 时按 {@link LIMITS.ctxUnknownMaxResume} 上限换代。 */
  resumes?: number;
  // 上一次更新的时刻。
  at: string;
  /**
   * 上一次模型回复的时刻。
   *
   * 续接复用宿主侧前缀缓存，缓存有效期按最后一条模型回复计算。
   * `at` 会在启动和占用写回时刷新，不能代表模型最后响应时间。
   */
  reply_at?: string;
  /**
   * 上一代的会话 id。
   *
   * 换代后旧会话仍留在宿主里，用于排查本代上下文丢失问题；
   * 仅记录，不参与续接判定。
   */
  previous?: string;
  // 实际运行本代的宿主 id；供记录使用，不参与判定。
  host?: string;
  // 宿主会话文件的保存路径；宿主决定位置，capitalist 仅记录不写入。
  path?: string;
}


// 追加段起始标记；按前缀匹配，且须与 `BlockerPromptService` 的 `BLOCKER_MARKER`、`spliceDirectives` 的插话标记保持一致。
const APPEND_SECTION_MARKS = ["【用户插话", "【上一轮卡点"] as const;

export class SessionLaneService {
  private static instance: SessionLaneService | null = null;

  static of(): SessionLaneService {
    return (SessionLaneService.instance ??= new SessionLaneService());
  }

  // `.capitalist/sessions` 目录。
  sessionsDir(root: string): string {
    return sessions.dir(root);
  }

  private basePath(root: string, base: string): string {
    return sessions.lane(root, base);
  }

  // 会话基名的字符集归一化：仅保留小写字母、数字与连字符。
  private slug(text: string): string {
    return String(text ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
  }

  /**
   * 会话基名：一个任务一条会话。
   *
   * 主键取派单 id 的任务号：`4-1`、`4-2` 均为 `capitalist-4`。同一任务的重派与暂停恢复续接同一条会话，
   * 上下文只在任务内流动，其他任务无法访问。
   *
   * 无任务号的派单（历史 `D-<随机串>`）按派单号单独新建一条会话：既不与其他任务共用，也不进行任务内续接。
   * 不按分片或分类标签派生——同分片会跨任务，旧实现即如此将两个任务的上下文合并。
   */
  laneBaseId(dispatchId: string): string {
    const raw = String(dispatchId ?? "").trim().replace(/^d-/i, "");
    if (!raw) return "";
    const taskNo = /^\d+/.exec(raw)?.[0] ?? "";
    // 任务号仅含数字；无任务号时用派单号自身，截断仅防超长标识。
    return `capitalist-${(taskNo || SessionLaneService.of().slug(raw)).slice(0, 24)}`;
  }

  // 扫描 `.capitalist/sessions` 下已登记映射，返回已占用的 current 集合。
  private usedLaneIds(root: string): Set<string> {
    const out = new Set<string>();
    const dir = SessionLaneService.of().sessionsDir(root);
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return out;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const st = JSON.parse(readFileSync(join(dir, name), "utf8")) as LaneState;
        if (st && typeof st.current === "string" && st.current) out.add(st.current);
      } catch {
        // 损坏的记录跳过
      }
    }
    return out;
  }

  /**
   * 生成一条全局唯一的会话 id：v4 UUID。
   *
   * 会话 id 统一用 UUID：个别宿主对会话 id 形态有要求（如强制 UUID 或只收字母数字连字符），
   * UUID 对各宿主均通用。UUID 128 位取值空间使重名概率趋近于零，仍做双重检查兜底：既检查 `.capitalist/sessions`
   * 映射表，也查宿主配置目录下的残留会话文件；一旦冲突即重新生成，超过上限抛出异常而非静默复用。
   */
  private uniqueLaneId(root: string, base: string): string {
    for (let i = 0; i < LIMITS.idRetryMax; i += 1) {
      const cand = randomUUID();
      if (!SessionLaneService.of().usedLaneIds(root).has(cand) && !LaneStateService.of().hostSessionExists(cand)) return cand;
    }
    throw new Error(`生成唯一会话 id 失败（base=${base}）：连续 ${LIMITS.idRetryMax} 次 UUID 冲突`);
  }

  // 读取会话记录；无或损坏时返回 null（按首次处理）。
  readLane(root: string, base: string): LaneState | null {
    try {
      const st = JSON.parse(readFileSync(SessionLaneService.of().basePath(root, base), "utf8")) as LaneState;
      if (!st || typeof st.base !== "string" || typeof st.current !== "string") return null;
      return st;
    } catch {
      return null;
    }
  }

  private writeLane(root: string, st: LaneState): void {
    try {
      mkdirSync(SessionLaneService.of().sessionsDir(root), {recursive: true});
      writeFileSync(SessionLaneService.of().basePath(root, st.base), JSON.stringify(st, null, 1));
    } catch {
      // 写盘失败时按无记录处理，下一次按首次处理。
    }
  }

  // 获取 action 正文在首个追加段标记之前的部分计算指纹，追加段不计入。
  private fingerprintOf(action: string): string {
    let base = String(action ?? "");
    for (const mark of APPEND_SECTION_MARKS) {
      const at = base.indexOf(mark);
      if (at >= 0) base = base.slice(0, at);
    }
    return createHash("sha1").update(base.trim()).digest("hex").slice(0, 12);
  }

  /**
   * 选定派单所用的会话。
   *
   * 换代的界限仅有两条：上下文已满、闲置过久。同一任务的重派与暂停恢复均续接同一条会话；
   * 宿主中未找到会话文件属于技术回退——无法续接仅能新建一代，本代的过程由折叠摘要承接。
   *
   * 同一会话已被存活进程占用时不换代：换代会将正在执行的上下文丢弃，并使两条进程各写入一条会话。
   * 本模块返回阻塞标记，调用方本轮不启动，待占用释放后照常续接。
   *
   * `busy` 由调用方提供；本模块不读取工作进程记录，`WorkerHandle` 与看板各自判定会话占用。
   */
  pickLane(
    root: string,
    dispatch: Dispatch,
    busy: (sessionId: string) => boolean = () => false,
  ): WorkerSession {
    const base = SessionLaneService.of().laneBaseId(String(dispatch.id ?? ""));
    const sig = SessionLaneService.of().fingerprintOf(String(dispatch.action ?? ""));
    // 派单号为空：不写会话记录，单次会话使用后即丢弃，避免无标识的调用并入同一条 lane。
    if (!base) {
      return {id: SessionLaneService.of().uniqueLaneId(root, "capitalist-adhoc"), resume: false};
    }
    const st = SessionLaneService.of().readLane(root, base);

    // 首次：新建一条会话，id 带唯一后缀，不续接。
    if (!st) {
      const current = SessionLaneService.of().uniqueLaneId(root, base);
      SessionLaneService.of().writeLane(root, {
        base,
        current,
        gen: 0,
        sig,
        ctx_used: null,
        ctx_window: null,
        at: new Date().toISOString(),
      });
      return {id: current, resume: false};
    }

    /*
     * 达到上限、未知续接次数达上限、闲置过久、宿主会话缺失，任一成立才换代。
     * 占用判定读取会话文件的实时数值：`WorkersPhase` 的 `refreshLaneUsage` 每轮按日志增量刷新，不等进程退出。
     */
    const tooFull = LaneStateService.of().laneTooFull(st);
    const unknownSpent = LaneStateService.of().laneUnknownSpent(st);
    const stale = LaneStateService.of().laneStale(st);
    const missing = !LaneStateService.of().laneUsable(st);
    if (!tooFull && !unknownSpent && !stale && !missing) {
      if (busy(st.current)) {
        return {id: st.current, resume: true, blockedBy: "会话仍被上一轮进程占用"};
      }
      SessionLaneService.of().writeLane(root, {
        ...st,
        sig,
        // 数值已知时清零；未知续接上限只约束 `ctx_used` 为 null 的代。
        resumes: st.ctx_used === null ? (st.resumes ?? 0) + 1 : 0,
        at: new Date().toISOString(),
      });
      return {id: st.current, resume: true};
    }
    const why = tooFull
      ? "ctx_full"
      : unknownSpent
        ? "ctx_unknown"
        : stale
          ? "ctx_stale"
          : "session_missing";
    const next = SessionLaneService.of().rotateLane(root, st, why, sig);
    return {id: next.current, resume: false};
  }

  /**
   * 将一条派单会话切换到下一代。
   *
   * 自动换代（上下文满、占用未知续接到上限、闲置过久、宿主会话缺失）与用户手动新建会话共用本函数，
   * 换代规则仅有一份：代次 +1、重新生成会话 id、占用数值清零、续接计数归零。
   *
   * `sig` 由调用方提供：自动换代写入最新 action 指纹，手动换代沿用原指纹，不修改派单记录。
   */
  private rotateLane(root: string, st: LaneState, why: string, sig = st.sig): LaneState {
    const gen = st.gen + 1;
    const current = SessionLaneService.of().uniqueLaneId(root, `${st.base}-g${gen}`);
    LedgerModel.of().recordEvent(root, "lane_rotated", {
      base: st.base,
      from_gen: st.gen,
      to_gen: gen,
      ctx_used: st.ctx_used,
      limit: LaneStateService.of().laneLimit(st),
      why,
    });
    const next: LaneState = {
      base: st.base,
      current,
      gen,
      sig,
      previous: st.current,
      // 换代时清零占用数值：新一代从零开始。
      ctx_used: null,
      ctx_window: st.ctx_window,
      ctx_model: st.ctx_model ?? "",
      resumes: 0,
      at: new Date().toISOString(),
    };
    SessionLaneService.of().writeLane(root, next);
    /*
     * 先换代后折叠：新一代已保存，折叠失败只记 `history_fold_failed`，
     * 不影响 `gen + 1`、新 id、旧代不再续接与数值清零这四项。
     */
    new FoldService(root).foldLane(st.base, st.gen, why);
    return next;
  }

  /**
   * 将该任务根下仍在用的派单会话整体切换到下一代；派单已清空归档的任务号不再参与，切换这类会话没有意义。
   * 用户新建会话时调用：任务卡不变，此后的续接一律经由新会话，不再携带旧上下文。
   * 进行中进程仍持有旧会话；`recordLaneUsage` 只写当前代，旧代的数值不会覆盖新代。
   */
  rotateAllLanes(root: string, why = "user_new_session"): number {
    const dir = SessionLaneService.of().sessionsDir(root);
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith(".json"));
    } catch {
      // 目录不存在表示还没有派单会话，无事可做。
      return 0;
    }
    const live = SessionLaneService.of().basesInUse(root);
    let rotated = 0;
    for (const name of names) {
      const base = name.slice(0, -".json".length);
      if (!live.has(base)) continue;
      const st = SessionLaneService.of().readLane(root, base);
      if (!st) continue;
      SessionLaneService.of().rotateLane(root, st, why);
      rotated += 1;
    }
    return rotated;
  }

  /**
   * 记录里还有派单的会话基名：`pickLane` 只对记录里的派单取会话，清空归档之后这条 lane 不会再被命中。
   * 反过来，任何仍可能续接的 lane，其派单必然还在记录里。
   */
  basesInUse(root: string): Set<string> {
    const out = new Set<string>();
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      const base = SessionLaneService.of().laneBaseId(String(d.id ?? ""));
      if (base) out.add(base);
    }
    return out;
  }

  /**
   * 把工作进程的上下文占用写回其会话：运行中由 `WorkersPhase` 的 `refreshLaneUsage` 每轮刷新，退出时由 exit 回调与 `reap` 补写终值。
   *
   * 仅写当前代，旧代数值晚到时不覆盖新代。
   */
  recordLaneUsage(
    root: string,
    laneId: string,
    figures: { context_used: number | null; context_window: number | null; context_model?: string; replied_at?: string },
  ): void {
    if (!laneId) return;
    const base = SessionLaneService.of().laneBaseOf(root, laneId);
    const st = SessionLaneService.of().readLane(root, base);
    if (!st) return;
    // 旧代的退出回调晚到，不覆盖新代数值。
    if (st.current !== laneId) return;
    const now = new Date().toISOString();
    SessionLaneService.of().writeLane(root, {
      ...st,
      ctx_used: figures.context_used ?? st.ctx_used,
      ctx_window: figures.context_window ?? st.ctx_window,
      ctx_model: figures.context_model || st.ctx_model || "",
      at: now,
      // 续接时限按最后一条模型回复计算：调用方从日志解析该时刻；旧日志或空日志无法解析时，使用本次写回时间。
      reply_at: figures.replied_at || now,
    });
  }

  // 会话文件是否存在（调试/看板用）。
  laneExists(root: string, base: string): boolean {
    return existsSync(SessionLaneService.of().basePath(root, base));
  }

  /**
   * 由会话 id 反推其 base。
   *
   * 会话 id 是 v4 UUID，与 base 无字符串上的包含关系，无法用正则剥离。此处遍历
   * `.capitalist/sessions` 下的映射记录匹配 `current`，返回记录的 `base`：映射表是唯一事实
   * 来源。无法找到映射时返回空串（不推测）。
   */
  laneBaseOf(root: string, laneId: string): string {
    const id = String(laneId ?? "").trim();
    if (!id) return "";
    const dir = SessionLaneService.of().sessionsDir(root);
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return "";
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const st = JSON.parse(readFileSync(join(dir, name), "utf8")) as LaneState;
        if (st && st.current === id && typeof st.base === "string") return st.base;
      } catch {
        // 损坏记录跳过
      }
    }
    return "";
  }

  // 从工作进程记录获取会话 id；旧记录无该字段时返回空串。
  laneOfWorker(w: WorkerRecord | null | undefined): string {
    return String((w as unknown as { ai_session?: string } | null)?.ai_session ?? "");
  }
}
