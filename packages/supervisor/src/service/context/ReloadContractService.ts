// 重载契约解析：将守卫、记录与会话记录读成契约形态，独占 `session.json` 与 `active.json` 的写入。
// 仅做产物路径与类型的集中、需求原文的提取；不判定需求是否达成、不判定执行是否偏离、也不决定重载顺序。

import {ReloadPathsModel} from "../../model/context/ReloadPathsModel";
import {randomBytes} from "node:crypto";
import {existsSync, mkdirSync, rmSync} from "node:fs";
import {join} from "node:path";


import {FoldService} from "./FoldService";
import {LedgerModel} from "../../model/record/LedgerModel";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {reload as reloadLoc} from "../../model/record/PathLayoutModel";
import type {Dispatch} from "../../model/record/DispatchReadsModel";
import type {Policy} from "../../model/policy/PolicyModel";


// 重载目录：`.capitalist/reload`。所有产物均在此处，归档时不与业务记录混合存放。

/**
 * 本文件的阈值。调参仅在此处修改。
 * `reloadStaleMs` 随 reload 契约从 reload.ts 迁入本文件，取值不变。
 */
export const LIMITS = Object.freeze({
  // “重载进行中”标记的失效时间；重载是秒级动作，残留 active 说明写入该标记的进程已退出。
  reloadStaleMs: 3 * 60_000,
});


// 一个派单在快照里的状态。
export type ReloadItemState =
// 守卫中有分片，但无派单记录
  | "not_started"
  // open / claimed：排队或执行中
  | "in_progress"
  // 最后一个派单失败，等待重派
  | "failed"
  // 报过完成，但无可核对的确认（review，或 done 而证据记录中无）
  | "done_unverified"
  // 完成且有证据确认；重载后不得重派
  | "done_verified";


// 快照里一条派单的摘要。仅保留判断所需，不保留 action 全文（详情在 item.action 中）。
export interface ReloadDispatchRef {
  id: string;
  status: string;
  attempt: number;
  at: string;
  note: string;
  // 复验单标记：这类派单本身不是业务产出，不参与“业务是否完成”的判定
  reverify: boolean;
}


// 一个任务节点在快照里的记录。按派生链归并：同一事项的重派单算一个节点。
export interface ReloadItem {
  // 派生链键：链上第一个派单的 id。
  key: string;
  title: string;
  state: ReloadItemState;
  // 判定依据。重载后据此核对状态判定。
  why: string;
  // 需求原文，不压缩。
  action: string;
  // 重派计数：同一分片出现过的派单次数 - 1（累计规则，不受裁决重置影响）
  retries: number;
  // 当前连续失败次数（规则同 loop.shardRetry，受 retry_resets 影响）
  failures: number;
  dispatches: ReloadDispatchRef[];
  // 复验单 id（恢复计划写入；快照里只做记录）
  verify_dispatch?: string;
  verified_by?: string;
  verified_at?: string;
}


// 需求原文条目：来源 + 原文。
export interface ReloadRequirement {
  source: string;
  text: string;
}


// 用户插话（`.capitalist/ledger/direct.jsonl` 中未消费的部分）。
export interface ReloadDirective {
  at: string;
  text: string;
  shard: string;
}


// 未裁决提问。
export interface ReloadAsk {
  id: string;
  at: string;
  text: string;
  shard: string;
}


// 决策结论：每行一条，来自已回填的裁决记录。
export interface ReloadDecision {
  at: string;
  kind: string;
  text: string;
}


// 快照的统计，报告里的“前后对比”直接使用这份数。
export interface ReloadMetrics {
  // 重载前，各份记录的原始字符数合计
  before_chars: number;
  // 压缩后简报的字符数
  after_chars: number;
  events_total: number;
  events_dropped: number;
  events_kept: number;
  items: number;
  done_verified: number;
  done_unverified: number;
  unfinished: number;
  directives: number;
  asks: number;
}


// 守卫文件的新鲜度。
export interface PolicyFreshness {
  // 守卫文件绝对路径；state 中未记录或无法读取时为空串。
  path: string;
  // 文件最后修改时间（ISO）；无法读取时为空串。
  mtime: string;
  // 距当前时间的小时数；无法读取时为 null。
  age_hours: number | null;
  // 超过守卫过期时长未更新。
  stale: boolean;
}


/**
 * 比对守卫文件 mtime，变化即登记并提示重读。
 * 记录落在 `.capitalist/reload/policy-seen.json`，进程重启后仍可判定。
 */
export interface PolicyChange {
  // 变更前的 mtime；首次发现时为空串。
  from: string;
  // 变更后的 mtime。
  to: string;
  // 距上次发现的间隔小时数；首次发现为 null。
  gap_hours: number | null;
}


export interface ReloadSnapshot {
  version: 1;
  gen: number;
  at: string;
  at_ts: number;
  target: string;
  policy: string;
  next_action: string;
  requirements: ReloadRequirement[];
  items: ReloadItem[];
  directives: ReloadDirective[];
  asks: ReloadAsk[];
  decisions: ReloadDecision[];
  // 文件边界与禁止事项，原文行
  boundaries: string[];
  // 守卫文件新鲜度。
  policy_freshness?: PolicyFreshness;
  retries: Record<string, number>;
  /**
   * 进行中的派单按派单记录行序记录，恢复时依此顺序，不按任务编号排序。
   * 任务编号是身份标识，与下发顺序无关。
   */
  dispatch_order: ReloadOrderEntry[];
  /**
   * 未完成条目的恢复顺序（item key）。
   *
   * 按“分片第一个派单在记录里的行序”排；从未派过的分片按守卫顺序排在后面。
   * 恢复计划（buildResumePlan）的 reverify / pending 数组按它排序。
   */
  resume_order: string[];
  metrics: ReloadMetrics;
}


// 恢复计划里的一条待复验项。
export interface ResumeReverifyItem {
  key: string;
  title: string;
  action: string;
  // 分片被判定为“已做但未验证”的依据。
  why: string;
}


// 每条的恢复状态：由恢复计划的执行方推进。
export interface ResumeItemState {
  state: "pending" | "verifying" | "verified";
  verify_dispatch?: string;
  verified_by?: string;
  verified_at?: string;
}


// 重载恢复计划。
export interface ResumePlan {
  gen: number;
  at: string;
  // done_verified：不重派
  skip: Array<{ key: string; title: string; why: string }>;
  // done_unverified：必须派复验
  reverify: ResumeReverifyItem[];
  // 其余（未开始 / 执行中 / 失败）：交由监工的重派流程，不在此重复派单
  pending: Array<{ key: string; state: string }>;
  state: Record<string, ResumeItemState>;
  applied_at?: string;
}


// 快照里一条进行中单的原始下发顺序记录。
export interface ReloadOrderEntry {
  id: string;
  shard: string;
  status: string;
  at: string;
}


// `/api/supervisor` 下发的重载状态。
export interface ReloadStatus {
  active: boolean;
  // snapshot | compress | resume | done
  phase: string;
  gen: number;
  started_at: string;
  age_sec: number;
  // 触发来源：manual（capitalist reload / 监工动作）| context_overflow（上下文超限自动重载）
  trigger: string;
}


// `.capitalist/reload/active.json` 的结构。
// 换代的可选参数：简报长度沿用上一代、重载写入压缩后长度、清空列表写入 0。
export interface RotateOptions {
  briefChars?: number;
  at?: string;
  cause?: string;
}

// 写标记时的入参：阶段与代次由入口按流程提供，时间与触发来源可省略。
export interface ActiveMarkerInput {
  gen: number;
  phase: string;
  startedAt?: string;
  trigger?: string;
}

interface ActiveMarker {
  gen: number;
  phase: string;
  pid: number;
  started_at: string;
  at_ts: number;
  // 触发来源；旧标记无此字段，读作 manual。
  trigger?: string;
}


interface SessionRecord {
  gen: number;
  session_id: string;
  at: string;
  brief_chars: number;
  /**
   * 工作区标识：任务根本次生命周期的随机短串，写入会话 id。
   *
   * `session.json` 在 `.capitalist/reload/` 下，随 `.capitalist` 删除；文件缺失即新的
   * 生命周期，创建新标识，不续接同一目录上一轮的会话记录。历史记录缺该字段，首次读取
   * 时补写，原有会话 id 不变。
   */
  workspace?: string;
}


// 进行中状态：这些状态的节点在重载后仍需继续。
export const LIVE_STATUS: Readonly<Record<string, true>> = Object.freeze({
  [DISPATCH_STATUS.open]: true,
  [DISPATCH_STATUS.claimed]: true,
  [DISPATCH_STATUS.reported]: true,
  [DISPATCH_STATUS.review]: true,
});


// 监工对话会话 id 的公共前缀。hook 按该前缀识别对话层会话，换代与重载后不变。
export const CHAT_SESSION_PREFIX = "capitalist-chat";


// 会话 id 中的工作区标识。历史记录无该标识时提取为空串。
const WORKSPACE_IN_ID = new RegExp(`^${CHAT_SESSION_PREFIX}-w([a-f0-9]{6,16})(?:-|$)`);

export class ReloadContractService {
  private static instance: ReloadContractService | null = null;

  /**
   * 落盘失败时本轮沿用的会话 id，按任务根记录。
   *
   * `session.json` 无法写入说明任务根不可写，此时每轮新建 id 将使对话层丢失全部历史。
   * 同一进程内复用同一 id，可能关联到旧会话；跨进程重新生成，该状态本身已属异常，
   * 不再为其维护额外状态。
   */
  private readonly unsavedSession = new Map<string, string>();

  static of(): ReloadContractService {
    return (ReloadContractService.instance ??= new ReloadContractService());
  }

  /**
   * 需求原文：守卫 context 在前，进行中派单的正文按记录行序在后，逐字保存。
   * 压缩只针对“过程”，不针对“要求”。
   */
  parseRequirements(policy: Policy, rows: readonly Dispatch[]): ReloadRequirement[] {
    const out: ReloadRequirement[] = [];
    const ctx = policy.data.context;
    if (typeof ctx === "string" && ctx.trim()) out.push({source: "policy.context", text: ctx});
    for (const d of rows) {
      if (!LIVE_STATUS[String(d.status ?? "")]) continue;
      out.push({source: `派单 ${d.id}`, text: String(d.action ?? "")});
    }
    return out;
  }

  // 文件边界与禁止事项：从 env_notes 与 context 中逐行挑选出约束句，保留原文，不改写。
  parseBoundaries(policy: Policy): string[] {
    const boundaries: string[] = [];
    const summary = policy.data.env_notes?.summary;
    if (typeof summary === "string" && summary.trim()) boundaries.push(summary.trim());
    const ctx = policy.data.context;
    if (typeof ctx === "string") {
      for (const line of ctx.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        if (/禁止|不许|不得|不要|只改|只动|边界|范围：|别碰|红线/.test(t)) boundaries.push(t);
      }
    }
    return boundaries;
  }

  // 读恢复计划；未重载过时返回 null。
  readResumePlan(root: string): ResumePlan | null {
    const p = JsonFileUtils.of().readJson<ResumePlan | null>(ReloadPathsModel.of().resumePath(root), null);
    return p && Array.isArray(p.reverify) ? p : null;
  }

  // 读重载状态。过期标记（因进程中途退出而残留）会被清除，避免看板持续显示“重载中”。
  reloadStatus(root: string): ReloadStatus {
    const sess = JsonFileUtils.of().readJson<SessionRecord | null>(ReloadPathsModel.of().sessionPath(root), null);
    const gen = Number(sess?.gen ?? 0);
    const marker = JsonFileUtils.of().readJson<ActiveMarker | null>(ReloadPathsModel.of().activePath(root), null);
    if (!marker) {
      return {active: false, phase: "idle", gen, started_at: "", age_sec: 0, trigger: ""};
    }
    const started = String(marker.started_at ?? "");
    const phase = String(marker.phase ?? "snapshot");
    // `done` 表示重载已完成、仅收尾删除标记失败，按已结束处理，否则看板会持续显示“上下文优化中”。
    if (phase === "done") {
      return {
        active: false,
        phase: "done",
        gen: Number(marker.gen ?? gen),
        started_at: started,
        age_sec: 0,
        trigger: ""
      };
    }
    const ts = Number(marker.at_ts ?? 0) * 1000;
    const ageMs = Number.isFinite(ts) && ts > 0 ? Date.now() - ts : LIMITS.reloadStaleMs + 1;
    if (ageMs > LIMITS.reloadStaleMs) {
      try {
        rmSync(ReloadPathsModel.of().activePath(root), {force: true});
      } catch {
        // 删除失败时保留标记，由下一次读取重试删除
      }
      LedgerModel.of().recordEvent(root, "supervisor_reload_stale", {
        gen: marker.gen,
        phase: marker.phase,
        age_sec: Math.round(ageMs / 1000)
      });
      return {active: false, phase: "stale", gen, started_at: started, age_sec: Math.round(ageMs / 1000), trigger: ""};
    }
    return {
      active: true,
      phase,
      gen: Number(marker.gen ?? gen),
      started_at: started,
      age_sec: Math.max(0, Math.round(ageMs / 1000)),
      trigger: String(marker.trigger ?? "manual"),
    };
  }

  // 生成工作区标识：8 位十六进制，可区分同一目录下的多次生命周期。
  private freshWorkspace(): string {
    return randomBytes(4).toString("hex");
  }

  /**
   * 获取会话记录所属的工作区标识。
   *
   * 优先读取记录上的 `workspace`，其次从带标识的会话 id 还原；两处均无（历史记录）
   * 返回空串，由调用方决定生成新标识还是沿用旧 id。
   */
  private workspaceOf(sess: SessionRecord | null): string {
    const own = String(sess?.workspace ?? "").trim();
    if (/^[a-f0-9]{6,16}$/.test(own)) return own;
    return WORKSPACE_IN_ID.exec(String(sess?.session_id ?? "").trim())?.[1] ?? "";
  }

  // 工作区的基线会话 id。
  private chatSessionBase(ws: string): string {
    return `${CHAT_SESSION_PREFIX}-w${ws}`;
  }

  /**
   * 读取会话记录。
   *
   * 文件不存在时直接返回 null，不查看读缓存：`readJson` 的缓存有效期 300ms 且仅有写路径
   * 会使其失效，用户删除 `.capitalist` 后立刻再读会取到上一轮的记录，将新工作区误判成
   * 旧工作区，续接本应丢弃的历史。存在性判断必须先于缓存。
   */
  readSessionRecord(root: string): SessionRecord | null {
    const file = ReloadPathsModel.of().sessionPath(root);
    if (!existsSync(file)) return null;
    return JsonFileUtils.of().readJson<SessionRecord | null>(file, null);
  }

  // 工作区的第 `gen` 代会话，供超限换代与清空列表使用。
  private chatSessionGen(ws: string, gen: number): string {
    return `${this.chatSessionBase(ws)}-c${gen}`;
  }

  // 工作区的第 `gen` 代重载会话。
  private chatSessionReload(ws: string, gen: number): string {
    return `${this.chatSessionBase(ws)}-r${gen}`;
  }

  /**
   * 切换到工作区的下一代会话，并保存 `session.json`。三处调用（超限换代、完整重载、清空列表）共用本函数，会话 id 的构造规则仅有一份；
   * 缺失工作区标识的历史记录在此补写新标识，旧会话 id 不再沿用，记录不受影响。
   * `briefChars` 是写入新记录的简报长度，由调用方指定（换代沿用上一代、重载使用压缩后长度、清空列表写入 0），本函数不做推断。
   * `cause` 仅用于历史折叠：默认 `turn_cap`，重载传入 `reload`，用户新建传入 `user_new_session`；先换会话后折叠，折叠失败不影响换代。
   */
  rotateChatSession(root: string, kind: "gen" | "reload", opts: RotateOptions = {}): SessionRecord {
    const {briefChars = 0, at = new Date().toISOString(), cause = kind === "reload" ? "reload" : "turn_cap"} = opts;
    const prev = this.readSessionRecord(root);
    const ws = this.workspaceOf(prev) || this.freshWorkspace();
    const gen = Math.max(0, Number(prev?.gen ?? 0)) + 1;
    const rec: SessionRecord = {
      gen,
      session_id: kind === "reload" ? this.chatSessionReload(ws, gen) : this.chatSessionGen(ws, gen),
      at,
      brief_chars: Number.isFinite(briefChars) ? briefChars : 0,
      workspace: ws,
    };
    JsonFileUtils.of().writeJson(ReloadPathsModel.of().sessionPath(root), rec);
    // 被取代的上一代：`gen - 1`。首代（gen 1）折叠 gen 0。
    new FoldService(root).foldLane(this.chatSessionBase(ws), gen - 1, cause);
    return rec;
  }

  /**
   * 监工对话当前使用的会话 id：有记录沿用记录上的 id，历史记录缺工作区标识时补写新标识、原有 id 不变，
   * 正在使用的任务根不因升级丢失上下文。
   * 无记录表示新的生命周期（`.capitalist` 已被删除，或从未有过对话）：生成新标识并立即保存；固定的回退名称
   * `capitalist-chat` 会与宿主库中上一轮记录重名，将该目录历次对话的全部历史重新送入模型。
   */
  reloadSessionId(root: string): string {
    const sess = this.readSessionRecord(root);
    const id = String(sess?.session_id ?? "").trim();
    if (id) {
      this.unsavedSession.delete(root);
      if (!this.workspaceOf(sess)) {
        // 历史记录：仅补标识，会话 id 与代次原样保留。
        const ws = this.freshWorkspace();
        try {
          JsonFileUtils.of().writeJson(ReloadPathsModel.of().sessionPath(root), {...sess, workspace: ws});
        } catch {
          // 补写失败不影响本轮对话，下次重试
        }
      }
      return id;
    }

    const ws = this.freshWorkspace();
    const fresh = this.chatSessionBase(ws);
    try {
      JsonFileUtils.of().writeJson(ReloadPathsModel.of().sessionPath(root), {
        gen: 0,
        session_id: fresh,
        at: new Date().toISOString(),
        brief_chars: 0,
        workspace: ws,
      });
      this.unsavedSession.delete(root);
    } catch {
      // 无法写入也返回新 id：本轮使用空会话，不回退到与旧记录重名的固定 id。
      const memo = this.unsavedSession.get(root);
      if (memo) return memo;
      this.unsavedSession.set(root, fresh);
    }
    LedgerModel.of().recordEvent(root, "chat_session_new", {
      scope: "capitalist",
      session: fresh,
      workspace: ws,
      previous: ""
    });
    return fresh;
  }

  // 当前监工对话会话的代次（session.json 的 gen）。
  currentSupervisorGen(root: string): number {
    const sess = this.readSessionRecord(root);
    return Math.max(0, Number(sess?.gen ?? 0));
  }

  // 写“重载进行中”标记（`active.json` 的唯一写入点）；入口按阶段改写 phase。
  writeActiveMarker(root: string, marker: ActiveMarkerInput): void {
    mkdirSync(ReloadPathsModel.of().reloadDir(root), {recursive: true});
    const body: ActiveMarker = {
      gen: marker.gen,
      phase: marker.phase,
      pid: process.pid,
      started_at: marker.startedAt ?? "",
      at_ts: Date.now() / 1000,
      trigger: marker.trigger ?? "manual",
    };
    JsonFileUtils.of().writeJson(ReloadPathsModel.of().activePath(root), marker);
  }
}
