/** 会话历史折叠层的查询规则：列表、检索、详情与 `--json` envelope，看板 HTTP 与 CLI 共用，避免两处参数拼装不一致。
 *  只读折叠索引，不重建摘要——重建在 `FoldService`。 */

import {ParseUtils} from "../../kernel/util/ParseUtils";
import {type FoldIndexRow, type FoldRecord, FoldModel} from "../../model/record/FoldModel";
import {FoldQueryModel} from "../../model/record/FoldQueryModel";


// 本文件的阈值。调参仅在此处修改。
export const LIMITS = Object.freeze({
  // 单次返回的条数上限：界面与 CLI 同一规则，超过不放大响应体。
  maxLimit: 200,
  defaultLimit: 20,
});


export interface HistoryQuery {
  lane?: string;
  since?: string;
  limit?: number;
  includeArchived?: boolean;
}

export class HistoryQueryService {
  private static instance: HistoryQueryService | null = null;

  static of(): HistoryQueryService {
    return (HistoryQueryService.instance ??= new HistoryQueryService());
  }

  /**
   * 条数收敛：非法值回退到默认值，超过上限按上限处理。
   *
   * 上限置于此处而非各调用方，是因为分页游标 `next` 直接由 limit 推导得出，
   * 两端规则不一致将使同一份数据在界面与 CLI 上分页结果不同。
   */
  clampLimit(want: unknown, fallback: number = LIMITS.defaultLimit): number {
    return ParseUtils.asInt(want, {min: 1, max: LIMITS.maxLimit}) ?? fallback;
  }

  // 将可选字段折算成 model 层所需的入参：空串不传递，避免将“未筛选”写为空条件。
  private queryOpts(q: HistoryQuery): { lane?: string; since?: string; limit: number; includeArchived?: boolean } {
    return {
      ...(q.lane ? {lane: q.lane} : {}),
      ...(q.since ? {since: q.since} : {}),
      limit: HistoryQueryService.of().clampLimit(q.limit),
      ...(q.includeArchived ? {includeArchived: true} : {}),
    };
  }

  // 列表：按 lane / since 过滤，按 limit 截断。
  listHistory(root: string, q: HistoryQuery = {}): FoldIndexRow[] {
    return FoldQueryModel.of().listFolds(root, HistoryQueryService.of().queryOpts(q));
  }

  // 检索：大小写不敏感子串，命中段名随行返回。
  searchHistory(root: string, keyword: string, q: HistoryQuery = {}): Array<FoldIndexRow & { hit: string }> {
    return FoldQueryModel.of().searchFolds(root, keyword, HistoryQueryService.of().queryOpts(q)).map((h) => ({
      ...h.row,
      hit: h.hit
    }));
  }

  // 详情：无该代时返回 null，由调用方决定是 404 还是空提示。
  readHistoryFold(root: string, lane: string, genText: string): FoldRecord | null {
    if (!lane || !/^\d+$/.test(genText)) return null;
    return FoldModel.of().readFold(root, lane, Number(genText));
  }

  // 详情 envelope：看板 HTTP 与 CLI `--json` 同一份字段。
  foldEnvelope(rec: FoldRecord): Record<string, unknown> {
    return {
      ok: true,
      lane: rec.lane,
      gen: rec.gen,
      fold_id: rec.fold_id,
      kind: rec.kind,
      at: rec.at,
      items: rec.items,
      metrics: rec.metrics,
      truncated: rec.truncated,
      evicted: false,
      sources: rec.sources,
    };
  }
}
