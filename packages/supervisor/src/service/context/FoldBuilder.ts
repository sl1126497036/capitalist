/** 组装一份折叠记录：窗口内取材、按代次归并、超限时降级为摘要。 */

import {TextUtils} from "../../kernel/util/TextUtils";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {
  LIMITS,
  FOLD_VERSION,
  type FoldIndexRow,
  type FoldItem,
  type FoldItemType,
  type FoldKind,
  type FoldRecord,
  type FoldRef,
  type FoldResult,
  type IndexState,
  type Row,
  type SourceEnv,
  FoldModel
} from "../../model/record/FoldModel";
import {LaneUtils} from "../../kernel/util/LaneUtils";
import type {Dispatch} from "../../model/record/DispatchReadsModel";
import {LanesModel} from "../../model/record/LanesModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {FoldItems} from "./FoldItems";
import {FoldRetention} from "./FoldRetention";

interface LaneSlice {
  kind: FoldKind;
  dispatchIds: Set<string>;
  dispatches: Dispatch[];
  items: FoldItem[];
}

interface FoldInput {
  root: string;
  lane: string;
  gen: number;
  cause: string;
  env: SourceEnv;
}

interface BuildArgs {
  root: string;
  lane: string;
  gen: number;
  cause: string;
  nextGen: number;
  env: SourceEnv;
  rev: number;
  prevAt: string;
}

export class FoldBuilder {
  private static instance: FoldBuilder | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): FoldBuilder {
    return (FoldBuilder.instance ??= new FoldBuilder());
  }

  causeOfRotation(env: SourceEnv, lane: string, gen: number, fallback: string): string {
    let hit = fallback;
    for (const e of env.events) {
      const name = String(e.event ?? e.kind ?? "");
      if (name !== "lane_rotated" && name !== "context_compacted") continue;
      const base = String(e.base ?? e.lane ?? "");
      if (base !== lane) continue;
      const from = Number(e.from_gen ?? e.gen_from ?? -1);
      if (from !== gen) continue;
      const why = String(e.why ?? e.trigger ?? e.source ?? "").trim();
      if (why) hit = why;
    }
    return hit;
  }


  buildFold(args: BuildArgs): FoldRecord {
    const {lane, gen, cause, nextGen, env, rev} = args;
    const slice = this.collectLane(env, lane);
    const sorted = this.orderByAt(slice.items);
    const now = new Date().toISOString();
    const from = args.prevAt || sorted[0]?.at || now;
    const to = now;
    const windowed = sorted.filter((i) => FoldItems.of().within(i.at, from <= to ? from : to, to));
    const limited = FoldItems.of().applyFoldLimits(windowed.length > 0 ? windowed : sorted);
    const events = this.countEvents(env, slice.kind, slice.dispatchIds, from, to);

    return {
      v: FOLD_VERSION,
      fold_id: LaneUtils.foldIdOf(lane, gen),
      lane,
      gen,
      next_gen: nextGen,
      kind: slice.kind,
      cause,
      at: now,
      window: {from, to},
      items: limited.items,
      metrics: {
        events,
        dispatches: slice.dispatches.length,
        chars: FoldItems.of().charsOf(limited.items),
        dropped: limited.dropped,
      },
      truncated: limited.truncated,
      sources: env.files,
      rev,
    };
  }

  // 获取本 lane 的派单与条目。申报与插话仅归属工作进程 lane：二者按派单过滤，监工与判定脑
  // 不持有任何派单的正文，否则同一条申报将同时出现在多个 lane 的摘要中。
  private collectLane(env: SourceEnv, lane: string): LaneSlice {
    const dispatchIds = new Set<string>();
    const dispatches: Dispatch[] = [];
    for (const d of env.dispatches) {
      const id = String(d.id ?? "");
      if (!id) continue;
      if (LaneUtils.laneOfDispatchId(id) !== lane) continue;
      dispatchIds.add(id);
      dispatches.push(d);
    }

    const kind = LaneUtils.foldKindOf(lane);
    const items: FoldItem[] = [...FoldItems.of().dispatchItems(dispatches)];
    if (kind === "worker_lane") {
      items.push(...FoldItems.of().reportItems(env.reports, dispatchIds));
      items.push(...FoldItems.of().directItems(env.direct, dispatchIds, lane));
    }
    items.push(...FoldItems.of().eventItems(env.events, kind, dispatchIds, lane));
    return {kind, dispatchIds, dispatches, items};
  }

  // 按记录时间升序；时间缺失的排在最后，保持源顺序。
  private orderByAt(items: readonly FoldItem[]): FoldItem[] {
    return items
      .map((item, index) => ({item, index}))
      .sort((a, b) => {
        const sa = a.item.at;
        const sb = b.item.at;
        if (sa === sb) return a.index - b.index;
        return sa < sb ? -1 : 1;
      })
      .map((x) => x.item);
  }

  // 统计处于窗口内的历史事件；折叠自身的事件不计数，避免摘要反复记录同一动作。
  private countEvents(env: SourceEnv, kind: FoldKind, dispatchIds: Set<string>, from: string, to: string): number {
    return env.events.filter((e) => {
      const name = String(e.event ?? e.kind ?? "");
      if (name === "history_folded" || name === "history_fold_failed") return false;
      if (kind === "supervisor_chat") return FoldItems.of().within(String(e.at ?? ""), from, to);
      return dispatchIds.has(String(e.dispatch ?? ""));
    }).length;
  }

  // ---------- 折叠入口 ----------

  failResult(lane: string, gen: number, error: string): FoldResult {
    return {
      ok: false,
      fold_id: LaneUtils.foldIdOf(lane, gen),
      lane,
      gen,
      items: 0,
      chars: 0,
      truncated: false,
      error,
    };
  }

  foldInternal(input: FoldInput): FoldResult {
    const {root, lane, gen, cause, env} = input;
    const state = FoldModel.of().readIndexState(root);
    const id = LaneUtils.foldIdOf(lane, gen);
    const prev = state.latest.get(id);
    const kind = LaneUtils.foldKindOf(lane);
    const nextGen = LanesModel.of().nextGenFor(root, lane, gen, kind);
    const prevAt = this.latestAtOf(state, lane);

    if (prev) {
      if (FoldModel.of().isTombstone(prev)) {
        // 摘要已淘汰：仅补充指针所指的位置，不重建正文。
        if (nextGen > gen && Number(prev.next_gen ?? -1) === -1) {
          const row: FoldIndexRow = {...prev, next_gen: nextGen, rev: Number(prev.rev ?? 1) + 1};
          delete row.evicted_at;
          row.evicted = true;
          FoldModel.of().appendIndex(root, row);
          return {
            ok: true,
            fold_id: id,
            lane,
            gen,
            items: Number(prev.items ?? 0),
            chars: 0,
            truncated: false,
            skipped: true
          };
        }
        return {
          ok: true,
          fold_id: id,
          lane,
          gen,
          items: Number(prev.items ?? 0),
          chars: 0,
          truncated: false,
          skipped: true
        };
      }
      if (Number(prev.next_gen ?? -1) !== -1) {
        return {
          ok: true,
          fold_id: id,
          lane,
          gen,
          items: Number(prev.items ?? 0),
          chars: 0,
          truncated: false,
          skipped: true
        };
      }
      // 关闭/退役时写的摘要 `next_gen = -1`：仅补写该字段，不重建正文。
      if (nextGen > gen) {
        const rec = FoldModel.of().readFoldRecord(root, lane, gen, false);
        if (rec) {
          const next: FoldRecord = {...rec, next_gen: nextGen, rev: rec.rev + 1};
          FoldModel.of().writeFoldFiles(root, next);
          FoldModel.of().appendIndex(root, FoldModel.of().indexRowOf(next));
          return {
            ok: true,
            fold_id: id,
            lane,
            gen,
            items: rec.items.length,
            chars: rec.metrics.chars,
            truncated: rec.truncated,
            skipped: false
          };
        }
      }
      // 已是终态且无后继代：幂等跳过，不重写正文。
      return {
        ok: true,
        fold_id: id,
        lane,
        gen,
        items: Number(prev.items ?? 0),
        chars: 0,
        truncated: false,
        skipped: true
      };
    }

    const rec = this.buildFold({root, lane, gen, cause, nextGen, env, rev: 1, prevAt});
    FoldModel.of().writeFoldFiles(root, rec);
    if (!FoldModel.of().appendIndex(root, FoldModel.of().indexRowOf(rec))) {
      return this.failResult(lane, gen, "索引写入失败");
    }
    LedgerModel.of().recordEvent(root, "history_folded", {
      lane,
      gen,
      fold_id: rec.fold_id,
      cause: rec.cause,
      items: rec.items.length,
      chars: rec.metrics.chars,
      truncated: rec.truncated,
    });
    FoldRetention.of().enforceRetention(root, lane);
    return {
      ok: true,
      fold_id: rec.fold_id,
      lane,
      gen,
      items: rec.items.length,
      chars: rec.metrics.chars,
      truncated: rec.truncated,
    };
  }

  latestAtOf(state: IndexState, lane: string): string {
    let at = "";
    for (const id of state.order) {
      const row = state.latest.get(id);
      if (!row || row.lane !== lane) continue;
      const v = String(row.at ?? "");
      if (v > at) at = v;
    }
    return at;
  }

  /**
   * 折叠一代 lane。幂等键是 `fold_id = <lane>:<gen>`：索引已有且 `next_gen != -1` 时跳过，不比较内容。
   * 失败只记 `history_fold_failed`，不抛出异常，不阻断调用方。
   */
}
