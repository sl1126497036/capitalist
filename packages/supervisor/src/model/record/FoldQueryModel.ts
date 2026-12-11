/**
 * 折叠记录的检索：按 lane、代次、时间窗过滤索引行，再按关键词命中摘要正文。
 *
 * 只读 FoldModel 保存的索引与摘要，不写任何文件。
 */

import {existsSync} from "node:fs";
import {LaneUtils} from "../../kernel/util/LaneUtils";
import {FoldModel, type FoldIndexRow, type FoldRecord, type ListOpts, type SearchHit} from "./FoldModel";

export class FoldQueryModel {
  private static instance: FoldQueryModel | null = null;

  static of(): FoldQueryModel {
    return (FoldQueryModel.instance ??= new FoldQueryModel());
  }

  private sinceMs(since?: string): number {
    const s = String(since ?? "").trim();
    if (!s) return 0;
    const m = /^(\d+)([dh])$/.exec(s);
    if (m) {
      const n = Number(m[1]);
      return Date.now() - n * (m[2] === "d" ? 86_400_000 : 3_600_000);
    }
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : 0;
  }

  private rowAtMs(row: FoldIndexRow): number {
    const t = Date.parse(String(row.at ?? ""));
    return Number.isFinite(t) ? t : 0;
  }

  /**
   * 列表：默认每个 lane 只返回最新一代；指定 `lane` 时返回该 lane 全部代次。
   *
   * 只读索引，不读摘要正文。`limit` 默认 20，上限 200。
   */
  listFolds(root: string, opts: ListOpts = {}): FoldIndexRow[] {
    const state = FoldModel.of().readIndexState(root, Boolean(opts.includeArchived));
    const since = this.sinceMs(opts.since);
    const lane = String(opts.lane ?? "").trim();
    const limit = Math.min(Math.max(1, Number(opts.limit ?? 20)), 200);

    const rows: FoldIndexRow[] = [];
    for (const id of state.order) {
      const row = state.latest.get(id);
      if (!row) continue;
      if (lane && row.lane !== lane) continue;
      if (since > 0 && this.rowAtMs(row) < since) continue;
      rows.push(row);
    }

    if (lane) {
      rows.sort((a, b) => Number(b.gen ?? 0) - Number(a.gen ?? 0));
      return rows.slice(0, limit);
    }

    const latest = new Map<string, FoldIndexRow>();
    for (const row of rows) {
      const cur = latest.get(String(row.lane ?? ""));
      if (!cur || Number(row.gen ?? 0) > Number(cur.gen ?? 0) || (Number(row.gen ?? 0) === Number(cur.gen ?? 0) && this.rowAtMs(row) > this.rowAtMs(cur))) {
        latest.set(String(row.lane ?? ""), row);
      }
    }
    return Array.from(latest.values())
      .sort((a, b) => this.rowAtMs(b) - this.rowAtMs(a))
      .slice(0, limit);
  }

  /**
   * 检索：大小写不敏感的子串匹配，匹配面为条目正文与 `head`。
   *
   * 同一 `fold_id` 只返回一次；墓碑命中时返回墓碑行，`hit` 为空串。
   */
  searchFolds(root: string, keyword: string, opts: ListOpts = {}): SearchHit[] {
    const q = String(keyword ?? "").trim().toLowerCase();
    if (!q) return [];
    const state = FoldModel.of().readIndexState(root, Boolean(opts.includeArchived));
    const since = this.sinceMs(opts.since);
    const lane = String(opts.lane ?? "").trim();
    const limit = Math.min(Math.max(1, Number(opts.limit ?? 20)), 200);
    const hits: SearchHit[] = [];
    const seen = new Set<string>();

    const ordered = state.order
      .map((id) => state.latest.get(id))
      .filter((r): r is FoldIndexRow => Boolean(r))
      .filter((r) => !lane || r.lane === lane)
      .filter((r) => since === 0 || this.rowAtMs(r) >= since)
      .sort((a, b) => (String(a.lane) === String(b.lane) ? Number(b.gen) - Number(a.gen) : this.rowAtMs(b) - this.rowAtMs(a)));

    for (const row of ordered) {
      if (seen.has(row.fold_id)) continue;
      seen.add(row.fold_id);
      if (FoldModel.of().isTombstone(row)) {
        if (String(row.fold_id).toLowerCase().includes(q) || String(row.lane).toLowerCase().includes(q)) {
          hits.push({row, hit: ""});
        }
        continue;
      }
      if (String(row.head ?? "").toLowerCase().includes(q)) {
        hits.push({row, hit: "head"});
        if (hits.length >= limit) break;
        continue;
      }
      const rec = FoldModel.of().readFoldRecord(root, row.lane, row.gen, false);
      if (!rec) continue;
      const hit = rec.items.find((i) => i.text.toLowerCase().includes(q));
      if (hit) {
        hits.push({row, hit: hit.type});
        if (hits.length >= limit) break;
      }
    }
    return hits;
  }
}
