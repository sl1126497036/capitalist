/**
 * 项目记忆：将用户习惯、运行环境与项目卡点持久化到 `.capitalist/config/memory.json`，
 * 监工重启后仍生效。只读写该文件，与任务记录解耦；写入失败不影响调度。
 * 条目数量、单条字数和总字数均有上限，卡点还会按保留期限清理。
 * 用户在面板删除的条目会保留正文留痕，自动记录不再写入相同内容。
 */

import {existsSync, statSync} from "node:fs";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {config as configLoc} from "../../model/record/PathLayoutModel";
// 本文件的阈值。调参只改本处。
export const LIMITS = Object.freeze({
  // 条目数上限，超限按时间从旧到新裁剪。
  memoryMax: 40,
  // 单条描述字符上限。
  memoryNoteMax: 160,
  // 全部条目正文的总字符上限。
  memoryTotalChars: 6000,
  // 卡点保留天数；超过期限且未再次命中的卡点在读取时清理。
  memoryTtlDays: 30,
  // 单次提示词最多注入的习惯条数。习惯长期保留，不使用卡点过期时间。
  habitPromptMax: 6,
  // 单次提示词最多注入的相关卡点条数。
  blockerPromptMax: 4,
  // 渲染条数的总上限，避免调用方传入整表后撑大提示词。
  memoryRenderMax: 10,
  // 删除留痕的条数上限，避免无限增长。
  memoryDismissedMax: 40,
  dayMs: 24 * 60 * 60 * 1000,
});

/**
 * 两类记忆：`habit` 收用户习惯与运行环境等既有事实，`blocker` 收项目卡点。
 * 存储值保持不变，旧任务根里的 `memory.json` 可直接读回。
 */
export type MemoryKind = "habit" | "blocker";
const MEMORY_KINDS: readonly MemoryKind[] = ["habit", "blocker"];

// 单条记忆。
export interface MemoryEntry {
  // 稳定 id（首次写入时生成，更新不变）。
  id: string;
  // 类别：习惯 / 环境等既有事实、项目卡点。
  kind: MemoryKind;
  // 匹配用的关键词（从正文中提炼，小写）。
  keys: string[];
  // 描述文本，供界面展示与提示词注入。
  note: string;
  // 合并到同一条目的累计次数。
  count: number;
  first_at: string;
  last_at: string;
  // 最近一次关联到的派单 id，便于回查记录。
  last_dispatch: string;
}

interface MemoryFile {
  at: string;
  entries: MemoryEntry[];
  // 用户在面板删除的正文；自动记录不再写入相同内容。
  dismissed?: string[];
}

/**
 * 进程内缓存，每个任务根一份。按 mtime/size 判失效；外部修改文件后，下一轮读到新值。
 */
interface CacheEntry {
  mtimeMs: number;
  size: number;
  entries: MemoryEntry[];
  dismissed: string[];
}

// 看板列表用的快照：条目、上限与当前占用，界面无需重复计算上述值。
export interface MemorySnapshot {
  at: string;
  entries: MemoryEntry[];
  limits: { max: number; note_max: number; total_chars: number; ttl_days: number };
  stats: { count: number; chars: number; habit: number; blocker: number };
}

/**
 * 文案规范条目的识别词。措辞存于记忆条目的 note 中，由 {@link copyStandardNote} 按需追加。
 * 文案规范条目不进入 {@link renderMemoryConstraints} 的通用注入，避免重复占上下文。
 */
export const COPY_STANDARD_MARKER = "文案规范";
/**
 * 派单正文追加约束；注入前先移除旧区块，避免重派时重复注入。
 *
 * 兼容旧标题：旧版写入的派单正文中区块头为“【调度经验记忆”，重派时仍需可移除。
 */
export const MEMORY_SECTION_HEADS = ["【项目记忆", "【调度经验记忆"];

export class MemoryModel {
  // 进程内缓存，每个任务根一份。按 mtime/size 判失效；外部改文件后下一轮读到新值。
  private readonly cache = new Map<string, CacheEntry>();

  private static instance: MemoryModel | null = null;

  static of(): MemoryModel {
    return (MemoryModel.instance ??= new MemoryModel());
  }

  isMemoryKind(v: unknown): v is MemoryKind {
    return v === "habit" || v === "blocker";
  }

  memoryPath(root: string): string {
    return configLoc.memory(root);
  }

  private clone(e: MemoryEntry): MemoryEntry {
    return {...e, keys: [...e.keys]};
  }

  // 补齐缺失字段并归一化；无法修复时返回 null。
  private normalize(raw: unknown): MemoryEntry | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Partial<MemoryEntry>;
    const note = String(r.note ?? "").replace(/\s+/g, " ").trim().slice(0, LIMITS.memoryNoteMax);
    if (!note) return null;
    const kind: MemoryKind = this.isMemoryKind(r.kind) ? r.kind : this.guessKind(note);
    const keys = Array.isArray(r.keys) && r.keys.length ? r.keys.map((k) => String(k).toLowerCase()).filter(Boolean) : this.keywordsOf(note, 10);
    const first = String(r.first_at ?? "").trim() || new Date().toISOString();
    const last = String(r.last_at ?? "").trim() || first;
    return {
      id: String(r.id ?? "").trim() || `mem-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`,
      kind,
      keys,
      note,
      count: Number.isFinite(Number(r.count)) && Number(r.count) > 0 ? Math.round(Number(r.count)) : 1,
      first_at: first,
      last_at: last,
      last_dispatch: String(r.last_dispatch ?? ""),
    };
  }

  // 无 kind 的条目按文本判定：命中习惯特征词为 `habit`，其余为 `blocker`。
  private guessKind(note: string): MemoryKind {
    return /习惯|偏好|总是|每次|一律|prefers?\b|always\b/i.test(note) ? "habit" : "blocker";
  }

  private tsOf(iso: string): number {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : 0;
  }

  // 裁剪顺序固定：先清理过期卡点，再限制条数和总字数；超限时优先删除最旧条目。单条字数在写入时截断。
  private prune(entries: MemoryEntry[]): { entries: MemoryEntry[]; changed: boolean } {
    const before = entries.length;
    const now = Date.now();
    const blockerTtlMs = LIMITS.memoryTtlDays * LIMITS.dayMs;
    // 习惯和环境属于长期约定，超过卡点保留期也不自动删除；但仍受条数和总字数限制。
    let out = entries.filter(
      (e) => e.kind === "habit" || now - Math.max(this.tsOf(e.last_at), this.tsOf(e.first_at)) <= blockerTtlMs,
    );
    out.sort((a, b) => this.tsOf(a.last_at) - this.tsOf(b.last_at) || this.tsOf(a.first_at) - this.tsOf(b.first_at));
    while (out.length > LIMITS.memoryMax) out.shift();
    let chars = out.reduce((n, e) => n + e.note.length, 0);
    while (out.length > 0 && chars > LIMITS.memoryTotalChars) {
      const gone = out.shift();
      chars -= gone ? gone.note.length : 0;
    }
    return {entries: out, changed: out.length !== before};
  }

  private persist(root: string, entries: MemoryEntry[], dismissed?: readonly string[]): void {
    try {
      // 删除留痕与条目写入同一文件；未传时沿用缓存值。
      const kept = (dismissed ?? this.cache.get(root)?.dismissed ?? [])
        .map((n) => String(n ?? "").trim())
        .filter(Boolean)
        .slice(-LIMITS.memoryDismissedMax);
      JsonFileUtils.of().writeJson(this.memoryPath(root), {
        at: new Date().toISOString(),
        entries,
        dismissed: kept
      } satisfies MemoryFile);
      const st = statSync(this.memoryPath(root));
      this.cache.set(root, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        entries: entries.map((x) => this.clone(x)),
        dismissed: [...kept]
      });
    } catch {
      // 写入失败不阻断派单主流程。
    }
  }

  /**
   * 读全部记忆；文件不存在或损坏时返回空表，不阻塞调度。
   * 读取时裁剪过期与超限条目并保存，避免注入失效内容。
   */
  loadMemories(root: string): MemoryEntry[] {
    const p = this.memoryPath(root);
    if (!existsSync(p)) {
      this.cache.delete(root);
      return [];
    }
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(p);
    } catch {
      return [];
    }
    const hit = this.cache.get(root);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.entries.map((x) => this.clone(x));

    const raw = JsonFileUtils.of().readJson<MemoryFile>(p, {at: "", entries: []});
    const list = Array.isArray(raw?.entries) ? raw.entries.map((x) => this.normalize(x)).filter((e): e is MemoryEntry => e !== null) : [];
    const dismissed = Array.isArray(raw?.dismissed)
      ? raw.dismissed.map((n) => String(n ?? "").trim()).filter(Boolean).slice(-LIMITS.memoryDismissedMax)
      : [];
    const pruned = this.prune(list);
    if (pruned.changed) this.persist(root, pruned.entries, dismissed);
    else this.cache.set(root, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      entries: pruned.entries.map((x) => this.clone(x)),
      dismissed
    });
    return pruned.entries.map((x) => this.clone(x));
  }

  // 当前任务根的人工删除留痕（正文列表）；未加载时先读取。
  private loadDismissed(root: string): string[] {
    this.loadMemories(root);
    return this.cache.get(root)?.dismissed ?? [];
  }

  // 删除留痕去重后追加（同文只留一条，超限移除最旧）。
  private withDismissed(list: readonly string[], note: string): string[] {
    const next = list.filter((n) => n !== note);
    next.push(note);
    return next.slice(-LIMITS.memoryDismissedMax);
  }

  // 人工重新新增同文条目时解除留痕。
  private withoutDismissed(list: readonly string[], note: string): string[] {
    return list.filter((n) => n !== note);
  }

  // 启动时预加载并清理过期条目（`runSupervisor` 开头调用）。
  primeMemory(root: string): MemoryEntry[] {
    return this.loadMemories(root);
  }

  // 从记忆正文提取匹配关键词：英文长词加中文二元组，过滤停用词后保留信息量较高的词。
  keywordsOf(text: string, max = 5): string[] {
    const s = String(text || "").toLowerCase();
    if (!s.trim()) return [];
    const stops = new Set([
      "the", "and", "for", "with", "this", "that", "not", "但", "的", "了", "是",
      "任务", "这个派单", "派单", "进程", "失败", "重派", "再次", "仍然", "已经",
    ]);
    const counts = new Map<string, number>();
    const add = (k: string): void => {
      if (k.length < 2 || stops.has(k)) return;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    };
    for (const w of s.match(/[a-z][a-z0-9_.-]{2,}/g) ?? []) add(w);
    const cjk = s.replace(/[^\u4e00-\u9fa5]+/g, " ");
    for (const seg of cjk.split(/\s+/)) {
      if (!seg) continue;
      for (let i = 0; i + 2 <= seg.length; i += 1) add(seg.slice(i, i + 2));
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
      .slice(0, max)
      .map(([k]) => k)
      .filter(Boolean);
  }

  // 两组关键词的重合数；至少重合 1 个即视为相关，重合越多越可能属于同一类记忆。
  private overlap(a: readonly string[], b: readonly string[]): number {
    const set = new Set(a);
    let n = 0;
    for (const k of b) if (set.has(k)) n += 1;
    return n;
  }

  // 正文归一化：与条目 note 同一规则，删除留痕按同一规则比对。
  private normalizeNote(text: string): string {
    return String(text || "").replace(/\s+/g, " ").trim().slice(0, LIMITS.memoryNoteMax);
  }

  /**
   * 记录一条记忆。同类别内按关键词重合（≥2，或单键完全命中）判为同类并合并，否则新建。
   * @param manual 面板人工新增：不查删除留痕，并解除同文留痕。
   */
  private recordLesson(
    root: string,
    note: string,
    ctx: { dispatch: string; kind: MemoryKind; manual: boolean },
  ): MemoryEntry | null {
    const text = this.normalizeNote(note);
    if (!text) return null;
    // 面板人工删除的正文不再自动写回；人工重新新增同文条目即解除留痕。
    const dismissed = this.loadDismissed(root);
    if (!ctx.manual && dismissed.includes(text)) return null;
    const dismissedNext = ctx.manual ? this.withoutDismissed(dismissed, text) : undefined;
    const keys = this.keywordsOf(text, 10);
    const entries = this.loadMemories(root);
    const useKind: MemoryKind = this.isMemoryKind(ctx.kind) ? ctx.kind : "blocker";
    const now = new Date().toISOString();
    let hit: MemoryEntry | null = null;
    let best = 0;
    for (const e of entries) {
      if (e.kind !== useKind) continue;
      const n = this.overlap(e.keys, keys);
      const exactSingle = (e.keys.length === 1 || keys.length === 1) && n >= 1;
      if (n >= 2 || exactSingle) {
        if (n > best) {
          hit = e;
          best = n;
        }
      }
    }
    if (hit) {
      hit.count += 1;
      hit.last_at = now;
      hit.note = text.length > hit.note.length ? text : hit.note;
      if (ctx.dispatch) hit.last_dispatch = ctx.dispatch;
      this.persist(root, entries, dismissedNext);
      return hit;
    }
    const entry: MemoryEntry = {
      id: `mem-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`,
      kind: useKind,
      keys,
      note: text,
      count: 1,
      first_at: now,
      last_at: now,
      last_dispatch: String(ctx.dispatch || ""),
    };
    entries.push(entry);
    this.persist(root, this.prune(entries).entries, dismissedNext);
    return entry;
  }

  // 记录调度卡点或习惯；面板人工删除的同文正文不再自动写回。
  rememberLesson(
    root: string,
    note: string,
    dispatch = "",
    kind: MemoryKind = "blocker",
  ): MemoryEntry | null {
    return this.recordLesson(root, note, {dispatch, kind, manual: false});
  }

  // 看板新增记忆，默认按 `habit` 收录；人工新增解除同文删除留痕。
  addMemory(root: string, note: string, kind: MemoryKind = "habit"): MemoryEntry | null {
    return this.recordLesson(root, note, {dispatch: "", kind, manual: true});
  }

  // 编辑一条记忆；更新后重新裁剪上限，id 不存在或正文为空返回 null。
  updateMemory(
    root: string,
    id: string,
    patch: { note?: string; kind?: MemoryKind },
  ): MemoryEntry | null {
    const want = String(id || "").trim();
    if (!want) return null;
    const entries = this.loadMemories(root);
    const idx = entries.findIndex((e) => e.id === want);
    if (idx < 0) return null;
    const cur = entries[idx];
    if (!cur) return null;
    const note = patch.note === undefined ? cur.note : String(patch.note).replace(/\s+/g, " ").trim().slice(0, LIMITS.memoryNoteMax);
    if (!note) return null;
    const kind = this.isMemoryKind(patch.kind) ? patch.kind : cur.kind;
    const next: MemoryEntry = {
      ...cur,
      note,
      kind,
      keys: note === cur.note ? cur.keys : this.keywordsOf(note, 10),
      last_at: new Date().toISOString(),
    };
    entries[idx] = next;
    this.persist(root, this.prune(entries).entries);
    return next;
  }

  // 删除一条记忆并留痕，使自动记录不再写回同文正文；id 不存在返回 false。
  deleteMemory(root: string, id: string): boolean {
    const want = String(id || "").trim();
    if (!want) return false;
    const entries = this.loadMemories(root);
    const gone = entries.find((e) => e.id === want);
    if (!gone) return false;
    this.persist(root, entries.filter((e) => e.id !== want), this.withDismissed(this.loadDismissed(root), gone.note));
    return true;
  }

  memorySnapshot(root: string): MemorySnapshot {
    const entries = this.loadMemories(root);
    return {
      at: new Date().toISOString(),
      entries,
      limits: {
        max: LIMITS.memoryMax,
        note_max: LIMITS.memoryNoteMax,
        total_chars: LIMITS.memoryTotalChars,
        ttl_days: LIMITS.memoryTtlDays,
      },
      stats: {
        count: entries.length,
        chars: entries.reduce((n, e) => n + e.note.length, 0),
        habit: entries.filter((e) => e.kind === "habit").length,
        blocker: entries.filter((e) => e.kind === "blocker").length,
      },
    };
  }

  // 选取与 `text` 相关的记忆：关键词命中即相关。
  memoriesFor(root: string, text: string): MemoryEntry[] {
    const keys = this.keywordsOf(String(text || ""), 24);
    if (keys.length === 0) return [];
    return this.loadMemories(root).filter((e) => this.overlap(e.keys, keys) > 0);
  }

  // 最近更新的习惯。通用习惯可能与当前任务没有相同关键词，但仍需作为稳定约束注入提示词。
  recentHabits(root: string, limit = LIMITS.habitPromptMax): MemoryEntry[] {
    return this.loadMemories(root)
      .filter((e) => e.kind === "habit")
      .sort((a, b) => this.tsOf(b.last_at) - this.tsOf(a.last_at) || this.tsOf(b.first_at) - this.tsOf(a.first_at))
      .slice(0, limit);
  }

}
