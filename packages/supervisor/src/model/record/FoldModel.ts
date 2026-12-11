/**
 * 折叠记录的存储层：摘要文件读写、索引行追加与回读、目录盘点与归档。
 * 只派生、不回写：读 `sessions/*.json`、写 `history/`，不改派单与状态；折叠流程在 `service/context/fold`。
 */

import {existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync} from "node:fs";
import {join} from "node:path";
import type {FoldKind} from "../../kernel/Types";
import {LaneUtils} from "../../kernel/util/LaneUtils";
import {TextUtils} from "../../kernel/util/TextUtils";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {history as historyLoc, ledger as ledgerLoc, mq as mqLoc, reload as reloadLoc} from "./PathLayoutModel";
import {DispatchReadsModel, type Dispatch} from "./DispatchReadsModel";

// ---------- 契约 ----------

// 折叠层共享的阈值：读取方与 `service/context/fold` 均按本处判断。
const LIMITS = Object.freeze({

  maxItems: 40,

  maxText: 240,
  // 单代摘要正文的裁剪上限：40 条 × 240 字外的结构开销仍落在 16 KB 内。
  maxBodyChars: 9_000,

  maxJsonBytes: 16 * 1024,

  maxMdChars: 6_000,

  keepGens: 8,

  keepDays: 30,

  totalBudgetBytes: 8 * 1024 * 1024,

  totalTargetBytes: 6 * 1024 * 1024,

  backfillMax: 50,

  headMax: 120,
});

export type {FoldKind};

export type FoldItemType = "decision" | "requirement" | "blocker" | "artifact" | "failure" | "open";

// 溯源指针：至少一项，指向记录中能回查对应条目的位置。
export interface FoldRef {
  at?: string;
  msg_id?: string;
  dispatch?: string;
  worker?: string;
  path?: string;
}

export interface FoldItem {
  type: FoldItemType;
  // ≤ 240 字，单行。
  text: string;
  at: string;
  refs: FoldRef[];
}

export interface FoldMetrics {
  events: number;
  dispatches: number;
  chars: number;
  dropped: number;
}

// `history/<lane>/gen-<n>.json`。
export interface FoldRecord {
  v: 1;
  fold_id: string;
  lane: string;
  gen: number;
  // 取代该代的代次；退役与关闭时为 `-1`。
  next_gen: number;
  kind: FoldKind;
  cause: string;
  at: string;
  window: { from: string; to: string };
  items: FoldItem[];
  metrics: FoldMetrics;
  truncated: boolean;
  sources: string[];
  // 重建次数，从 1 起。
  rev: number;
}

// `history/index.jsonl` 的一行；淘汰后追加同 `fold_id` 的墓碑行。
export interface FoldIndexRow {
  fold_id: string;
  lane: string;
  gen: number;
  next_gen?: number;
  kind?: FoldKind;
  cause?: string;
  at?: string;
  items?: number;
  // 首条摘要正文，≤ 120 字。
  head?: string;
  bytes?: number;
  rev?: number;
  evicted?: boolean;
  evicted_at?: string;
  moved_to?: string;
  // 索引行指向的文件损坏。
  corrupt?: boolean;
}

export interface FoldResult {
  ok: boolean;
  fold_id: string;
  lane: string;
  gen: number;
  items: number;
  chars: number;
  truncated: boolean;
  // 已存在且可读，本次未重建。
  skipped?: boolean;
  error?: string;
}

export interface SearchHit {
  row: FoldIndexRow;
  // 命中的段名，如 `decision`；墓碑命中为空串。
  hit: string;
}

export interface ListOpts {
  lane?: string;
  // `7d` / `24h` / ISO 时间。
  since?: string;
  limit?: number;
  // 含归档目录下 `history/` 的索引行。
  includeArchived?: boolean;
}

// ---------- 上限（历史注入的预算） ----------

const FOLD_VERSION = 1 as const;
const EVENT_SOURCE = "ledger/events.jsonl";
const DISPATCH_SOURCE = "inbox/dispatch.jsonl";
const REPORT_SOURCE = "mq/reports.jsonl";
const DIRECT_SOURCE = "ledger/direct.jsonl";

// ---------- 路径与 lane ----------

// ---------- 索引 ----------

export interface IndexState {
  // `fold_id` → 最后一次出现的行（墓碑行也保存在此）。
  latest: Map<string, FoldIndexRow>;
  // 文件顺序；用于同 `at` 时保持稳定。
  order: string[];
}

// ---------- 记录切片 ----------

export type Row = Record<string, unknown>;

export interface SourceEnv {
  events: Row[];
  dispatches: Dispatch[];
  reports: Row[];
  direct: Row[];
  // 实际存在的记录文件（相对任务根）。
  files: string[];
}

// ---------- 渲染 ----------

const SECTION_ORDER: readonly { type: FoldItemType; title: string }[] = [
  {type: "decision", title: "决策结论"},
  {type: "requirement", title: "需求"},
  {type: "blocker", title: "卡点"},
  {type: "artifact", title: "产出物"},
  {type: "failure", title: "失败"},
  {type: "open", title: "未完成"},
];

// ---------- 单点写入 ----------

// ---------- 读取 ----------

// ---------- 列表与检索 ----------

/**
 * 列表：默认每个 lane 只给最新一代；指定 `lane` 时给该 lane 全部代次。
 *
 * 只读索引，不读摘要正文。`limit` 默认 20，上限 200。
 */

/**
 * 检索：大小写不敏感的子串匹配，匹配面为条目正文与 `head`。
 *
 * 同一 `fold_id` 只返回一次；墓碑命中时返回墓碑行，`hit` 为空串。
 */

// ---------- 文件删除与盘点 ----------

// ---------- 归档目录 ----------

export class FoldModel {
  private static instance: FoldModel | null = null;

  static of(): FoldModel {
    return (FoldModel.instance ??= new FoldModel());
  }

  private archiveIndexFiles(root: string): string[] {
    const dir = join(historyLoc.dir(root), "..", "archive");
    const out: string[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return out;
    }
    for (const name of names.sort()) {
      if (!name.startsWith("cleared-")) continue;
      const file = join(dir, name, "history", "index.jsonl");
      if (existsSync(file)) out.push(file);
    }
    return out;
  }

  readIndexState(root: string, includeArchived = false): IndexState {
    const latest = new Map<string, FoldIndexRow>();
    const order: string[] = [];
    const files = [historyLoc.index(root), ...(includeArchived ? this.archiveIndexFiles(root) : [])];
    for (const file of files) {
      for (const row of JsonFileUtils.of().readJsonl<FoldIndexRow>(file)) {
        const id = String(row.fold_id ?? "");
        if (!id) continue;
        if (!latest.has(id)) order.push(id);
        latest.set(id, row);
      }
    }
    return {latest, order};
  }

  isTombstone(row: FoldIndexRow): boolean {
    return Boolean(row.evicted);
  }

  // 索引行写入：单行追加，失败交给调用方记事件。
  appendIndex(root: string, row: FoldIndexRow): boolean {
    return JsonFileUtils.of().appendJsonl(historyLoc.index(root), row);
  }

  private readRows(file: string): Row[] {
    return JsonFileUtils.of().readJsonl<Row>(file);
  }

  loadEnv(root: string): SourceEnv {
    const files: string[] = [];
    const eventsFile = ledgerLoc.events(root);
    const dispatchFile = join(root, ".capitalist", "inbox", "dispatch.jsonl");
    const reportFile = mqLoc.reports(root);
    const directFile = ledgerLoc.direct(root);
    if (existsSync(eventsFile)) files.push(EVENT_SOURCE);
    if (existsSync(dispatchFile)) files.push(DISPATCH_SOURCE);
    if (existsSync(reportFile)) files.push(REPORT_SOURCE);
    if (existsSync(directFile)) files.push(DIRECT_SOURCE);
    return {
      events: this.readRows(eventsFile),
      dispatches: DispatchReadsModel.of().readDispatches(root),
      reports: this.readRows(reportFile),
      direct: this.readRows(directFile),
      files,
    };
  }

  // 单代可读渲染（`.md`）：六段固定顺序，空段不出现。
  private renderFoldMarkdown(rec: FoldRecord): string {
    const lines = [
      `# ${rec.lane} 第 ${rec.gen} 代摘要`,
      "",
      `- 折叠时间：${rec.at}`,
      `- 原因：${rec.cause}`,
      `- 窗口：${rec.window.from} 至 ${rec.window.to}`,
      `- 条目：${rec.items.length} 条${rec.truncated ? "（已截断）" : ""}`,
      "",
    ];
    for (const s of SECTION_ORDER) {
      const list = rec.items.filter((i) => i.type === s.type);
      if (list.length === 0) continue;
      lines.push(`## ${s.title}`, "");
      for (const i of list) lines.push(`- ${i.text}`);
      lines.push("");
    }
    const text = lines.join("\n");
    return text.length <= LIMITS.maxMdChars ? text : `${text.slice(0, LIMITS.maxMdChars)}\n…（已截断）\n`;
  }

  private safeJsonBytes(rec: FoldRecord): number {
    return Buffer.byteLength(JSON.stringify(rec, null, 2), "utf8");
  }

  indexRowOf(rec: FoldRecord): FoldIndexRow {
    const row: FoldIndexRow = {
      fold_id: rec.fold_id,
      lane: rec.lane,
      gen: rec.gen,
      next_gen: rec.next_gen,
      kind: rec.kind,
      cause: rec.cause,
      at: rec.at,
      items: rec.items.length,
      head: TextUtils.oneLine(rec.items[0]?.text ?? "", LIMITS.headMax),
      bytes: this.safeJsonBytes(rec),
      rev: rec.rev,
      evicted: false,
    };
    return row;
  }

  writeFoldFiles(root: string, rec: FoldRecord): void {
    const dir = historyLoc.lane(root, rec.lane);
    mkdirSync(dir, {recursive: true});
    JsonFileUtils.of().writeAtomic(historyLoc.fold(root, rec.lane, rec.gen), JSON.stringify(rec, null, 2));
    JsonFileUtils.of().writeAtomic(historyLoc.render(root, rec.lane, rec.gen), this.renderFoldMarkdown(rec));
  }

  readFoldRecord(root: string, lane: string, gen: number, allowReloadFallback = true): FoldRecord | null {
    try {
      const file = historyLoc.fold(root, lane, gen);
      if (existsSync(file)) {
        const rec = JSON.parse(readFileSync(file, "utf8")) as FoldRecord;
        if (!rec || rec.v !== 1 || !Array.isArray(rec.items)) return null;
        return rec;
      }
    } catch {
      return null;
    }
    if (!allowReloadFallback) return null;
    return this.readReloadFallback(root, lane, gen);
  }

  // L1 未命中时读 `reload/history/gen-<n>-*.json`，不迁移文件。
  private readReloadFallback(root: string, lane: string, gen: number): FoldRecord | null {
    let names: string[] = [];
    try {
      names = readdirSync(reloadLoc.history(root));
    } catch {
      return null;
    }
    const hit = names.filter((n) => n.startsWith(`gen-${gen}-`) && n.endsWith(".json")).sort().pop();
    if (!hit) return null;
    try {
      const raw = JSON.parse(readFileSync(join(reloadLoc.history(root), hit), "utf8")) as Row;
      const text = TextUtils.oneLine(raw.brief ?? raw.summary ?? raw.text ?? "", LIMITS.maxText);
      if (!text) return null;
      const at = String(raw.at ?? new Date().toISOString());
      const item: FoldItem = {type: "decision", text, at, refs: [{at, path: `reload/history/${hit}`}]};
      return {
        v: FOLD_VERSION,
        fold_id: LaneUtils.foldIdOf(lane, gen),
        lane,
        gen,
        next_gen: -1,
        kind: LaneUtils.foldKindOf(lane),
        cause: "reload",
        at,
        window: {from: at, to: at},
        items: [item],
        metrics: {events: 0, dispatches: 0, chars: text.length, dropped: 0},
        truncated: false,
        sources: [`reload/history/${hit}`],
        rev: 1,
      };
    } catch {
      return null;
    }
  }

  // 读单代摘要；L1 未命中时回退 `reload/history`。
  readFold(root: string, lane: string, gen: number): FoldRecord | null {
    if (!LaneUtils.isHistoryLane(lane)) return null;
    return this.readFoldRecord(root, lane, gen);
  }

  removeFoldFiles(root: string, lane: string, gen: number): void {
    try {
      rmSync(historyLoc.fold(root, lane, gen), {force: true});
      rmSync(historyLoc.render(root, lane, gen), {force: true});
    } catch {
      // 删除失败时索引已标墓碑，读取方按墓碑处理
    }
  }

  historyBytes(root: string): {
    total: number;
    files: { file: string; lane: string; gen: number; size: number; mtimeMs: number }[]
  } {
    const out: { file: string; lane: string; gen: number; size: number; mtimeMs: number }[] = [];
    let total = 0;
    let lanes: string[] = [];
    try {
      lanes = readdirSync(historyLoc.dir(root));
    } catch {
      return {total, files: out};
    }
    for (const lane of lanes) {
      if (lane === "index.jsonl" || !LaneUtils.isHistoryLane(lane)) continue;
      let names: string[] = [];
      try {
        names = readdirSync(historyLoc.lane(root, lane));
      } catch {
        continue;
      }
      for (const name of names) {
        const m = /^gen-(\d+)\.(json|md)$/.exec(name);
        if (!m) continue;
        const file = join(historyLoc.lane(root, lane), name);
        try {
          const st = statSync(file);
          total += st.size;
          out.push({file, lane, gen: Number(m[1]), size: st.size, mtimeMs: st.mtimeMs});
        } catch {
          // 文件刚被删除
        }
      }
    }
    return {total, files: out};
  }

  // 将某 lane 的摘要目录搬进归档目录；返回归档内的相对路径，无法搬动时返回空串。
  historyToArchive(root: string, lane: string, stamp: string): string {
    const from = historyLoc.lane(root, lane);
    if (!existsSync(from)) return "";
    const to = join(historyLoc.dir(root), "..", "archive", `cleared-${stamp}`, "history", lane);
    try {
      mkdirSync(join(to, ".."), {recursive: true});
      renameSync(from, to);
    } catch {
      return "";
    }
    return `.capitalist/archive/cleared-${stamp}/history/${lane}`;
  }

  // 归档目录内的索引：指定 lane 的行按已淘汰状态写入，`moved_to` 指回归档位置。
  appendArchiveIndex(root: string, stamp: string, rows: readonly FoldIndexRow[], movedTo: string): void {
    const file = join(historyLoc.dir(root), "..", "archive", `cleared-${stamp}`, "history", "index.jsonl");
    mkdirSync(join(file, ".."), {recursive: true});
    JsonFileUtils.of().writeJsonl(file, rows.map((row) => ({...row, evicted: true, moved_to: movedTo})));
  }
}

export {FOLD_VERSION, LIMITS, SECTION_ORDER};
