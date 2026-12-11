/** 折叠的业务编排：折叠单代与全部 lane、补历史、重建。 */

import {SessionLedgerModel} from "../../model/record/SessionLedgerModel";
import {TextUtils} from "../../kernel/util/TextUtils";
import {LIMITS, type FoldResult, type SourceEnv, FoldModel} from "../../model/record/FoldModel";
import {LaneUtils} from "../../kernel/util/LaneUtils";
import {type PendingGen, LanesModel} from "../../model/record/LanesModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {FoldBuilder} from "./FoldBuilder";

/**
 * 折叠编排。仓库根是构造参数，不再逐方法传递；除此之外无其他状态。
 *
 * 需要折叠时创建一个实例即可，代价仅一次对象分配。
 */
export class FoldService {
  constructor(private readonly root: string) {
  }

  /**
   * 折叠一代 lane。幂等键是 `fold_id = <lane>:<gen>`：索引已有且 `next_gen != -1` 时跳过，不比较内容。
   * 失败只记 `history_fold_failed`，不抛出异常，不阻断调用方。
   */
  foldLane(lane: string, gen: number, cause: string): FoldResult {
    const root = this.root;
    const safeLane = String(lane ?? "");
    const g = Number(gen);
    if (!LaneUtils.isHistoryLane(safeLane)) return FoldBuilder.of().failResult(safeLane, Number.isFinite(g) ? g : -1, "无法归属 lane");
    if (!Number.isInteger(g) || g < 0) return FoldBuilder.of().failResult(safeLane, -1, "代次不合法");
    try {
      return FoldBuilder.of().foldInternal({root, lane: safeLane, gen: g, cause, env: FoldModel.of().loadEnv(root)});
    } catch (err) {
      const error = TextUtils.oneLine(TextUtils.errText(err), 200);
      LedgerModel.of().recordEvent(root, "history_fold_failed", {lane: safeLane, gen: g, cause, error});
      return FoldBuilder.of().failResult(safeLane, g, error);
    }
  }

  /**
   * 退役会话并折叠其当前代。
   *
   * 记录标记在 `model/record/ledger`；退役意味着不再续接，随之折叠该代，失败只记事件。
   */
  retireSessionAndFold(id: string, note = ""): boolean {
    if (!SessionLedgerModel.of().retireSession(this.root, id, note)) return false;
    const lane = LanesModel.of().laneOfSessionId(this.root, id);
    if (lane) this.foldCurrentLane(lane, "retired");
    return true;
  }

  /**
   * 启动补扫：对每个 lane 找出 `gen < current_gen` 且索引缺失的代，按时间升序补折叠。
   * 单次最多 50 代，超出记 `history_backfill_capped`。
   */
  backfillHistory(maxGens = LIMITS.backfillMax): { folded: number; skipped: number; failed: number } {
    const root = this.root;
    const result = {folded: 0, skipped: 0, failed: 0};
    let pending: PendingGen[] = [];
    try {
      pending = LanesModel.of().pendingGens(root, FoldModel.of().readIndexState(root));
    } catch {
      return result;
    }
    if (pending.length === 0) return result;

    const limit = Math.max(1, Math.floor(Number(maxGens) || LIMITS.backfillMax));
    if (pending.length > limit) {
      LedgerModel.of().recordEvent(root, "history_backfill_capped", {pending: pending.length, folded: limit});
      pending = pending.slice(pending.length - limit);
    }

    const env = FoldModel.of().loadEnv(root);
    for (const p of pending) {
      try {
        const cause = FoldBuilder.of().causeOfRotation(env, p.lane, p.gen, p.kind === "brain_lane" ? "brain_cap" : "ctx_full");
        const r = FoldBuilder.of().foldInternal({root, lane: p.lane, gen: p.gen, cause, env});
        if (r.ok) {
          if (r.skipped) result.skipped += 1;
          else result.folded += 1;
        } else {
          result.failed += 1;
        }
      } catch (err) {
        result.failed += 1;
        LedgerModel.of().recordEvent(root, "history_fold_failed", {
          lane: p.lane,
          gen: p.gen,
          cause: "backfill",
          error: TextUtils.oneLine(TextUtils.errText(err), 200),
        });
      }
    }
    return result;
  }

  /**
   * 统一折叠全部未折叠的当前代，`next_gen` 写入 `-1`。
   *
   * 任务根关闭（`restart` / `supervise-stop`）时调用；幂等，已折叠的代直接跳过。
   */
  foldOpenLanes(cause: string): { folded: number; skipped: number; failed: number } {
    const root = this.root;
    const out = {folded: 0, skipped: 0, failed: 0};
    let env: SourceEnv;
    try {
      env = FoldModel.of().loadEnv(root);
    } catch {
      return out;
    }
    const state = FoldModel.of().readIndexState(root);
    for (const cur of LanesModel.of().currentLanes(root)) {
      const row = state.latest.get(LaneUtils.foldIdOf(cur.lane, cur.gen));
      if (row && (FoldModel.of().isTombstone(row) || Number(row.next_gen ?? -1) !== -1)) {
        out.skipped += 1;
        continue;
      }
      try {
        const r = FoldBuilder.of().foldInternal({root, lane: cur.lane, gen: cur.gen, cause, env});
        if (r.ok) {
          if (r.skipped) out.skipped += 1;
          else out.folded += 1;
        } else {
          out.failed += 1;
        }
      } catch {
        out.failed += 1;
      }
    }
    return out;
  }

  /** 折叠某 lane 的当前代；lane 未登记时返回 null。 */
  foldCurrentLane(lane: string, cause: string): FoldResult | null {
    const cur = LanesModel.of().currentLanes(this.root).find((c) => c.lane === lane);
    if (!cur) return null;
    return this.foldLane(lane, cur.gen, cause);
  }

  /**
   * 重算一代：重读记录切片，`rev + 1`，原子替换正文。
   *
   * @returns 失败原因；成功返回空串。
   */
  rebuildFold(lane: string, gen: number): string {
    const root = this.root;
    if (!LaneUtils.isHistoryLane(lane)) return "无法归属 lane";
    const g = Number(gen);
    if (!Number.isInteger(g) || g < 0) return "代次不合法";
    try {
      const prev = FoldModel.of().readFoldRecord(root, lane, g, false);
      const rev = (prev?.rev ?? 0) + 1;
      const kind = LaneUtils.foldKindOf(lane);
      const env = FoldModel.of().loadEnv(root);
      const nextGen = LanesModel.of().nextGenFor(root, lane, g, kind);
      const rec = FoldBuilder.of().buildFold({
        root,
        lane,
        gen: g,
        cause: prev?.cause ?? "rebuild",
        nextGen,
        env,
        rev,
        prevAt: "",
      });
      FoldModel.of().writeFoldFiles(root, rec);
      FoldModel.of().appendIndex(root, FoldModel.of().indexRowOf(rec));
      LedgerModel.of().recordEvent(root, "history_folded", {
        lane,
        gen: g,
        fold_id: rec.fold_id,
        cause: rec.cause,
        items: rec.items.length,
        chars: rec.metrics.chars,
        truncated: rec.truncated,
        rebuild: true,
      });
      return "";
    } catch (err) {
      const error = TextUtils.oneLine(TextUtils.errText(err), 200);
      LedgerModel.of().recordEvent(root, "history_fold_failed", {lane, gen: g, cause: "rebuild", error});
      return error;
    }
  }

  /** 全量重建：删除 L1 摘要（保留索引墓碑），按补扫逻辑重新处理全部已折叠代。 */
  rebuildAll(): { rebuilt: number; failed: number } {
    const root = this.root;
    const out = {rebuilt: 0, failed: 0};
    const state = FoldModel.of().readIndexState(root);
    for (const row of state.latest.values()) {
      if (FoldModel.of().isTombstone(row)) continue;
      const lane = String(row.lane ?? "");
      const gen = Number(row.gen ?? -1);
      if (!lane || gen < 0) continue;
      // 无法删除时由以下重建覆盖。
      FoldModel.of().removeFoldFiles(root, lane, gen);
      const err = this.rebuildFold(lane, gen);
      if (err) out.failed += 1;
      else out.rebuilt += 1;
    }
    return out;
  }
}
