/** 会话历史折叠层的只读路由：三个入口共用同一 envelope，与 CLI `--json` 同构。
 *  查询规则（条数上限、过滤、字段）在 `service/context/historyQuery`；鉴权与方法判定在分发前置完成。 */

import type {RouteDef} from "../RouteDef";
import {API_CODE, ApiError, DomainError, FUNCTION_CODE} from "../../../kernel/Errors";
import {HistoryQueryService} from "../../../service/context/HistoryQueryService";
import {BoardHttp} from "../BoardHttp";
import {MessageSnapshotService} from "../../../service/board/message/MessageSnapshotService";
import type {BoardCtx} from "../../../service/board/BoardTypes";

export class HistoryApi {
  private static instance: HistoryApi | null = null;

  static of(): HistoryApi {
    return (HistoryApi.instance ??= new HistoryApi());
  }

  // 带 `q` 参数时执行检索
  handleHistory(ctx: BoardCtx): void {
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    const archived = BoardHttp.of().queryText(ctx, "archived");
    const query = {
      lane: BoardHttp.of().queryText(ctx, "lane") ?? "",
      since: BoardHttp.of().queryText(ctx, "since") ?? "",
      limit: HistoryQueryService.of().clampLimit(BoardHttp.of().queryText(ctx, "limit")),
      includeArchived: archived === "1" || archived === "true",
    };
    const keyword = BoardHttp.of().queryText(ctx, "q") ?? "";

    if (keyword) {
      const rows = HistoryQueryService.of().searchHistory(root, keyword, query);
      BoardHttp.of().sendJson(ctx, {ok: true, rows, total: rows.length, next: null});
      return;
    }

    const rows = HistoryQueryService.of().listHistory(root, query);
    BoardHttp.of().sendJson(ctx, {
      ok: true,
      rows,
      total: rows.length,
      next: rows.length >= query.limit ? query.limit : null
    });
  }

  // 路径段由动态路由匹配后交给本处理器
  handleHistoryDetail(ctx: BoardCtx): void {
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    const path = (ctx.url.split("?")[0] ?? "").replace(/\/+$/, "");
    const parts = path.split("/").filter(Boolean);
    // `/api/history/<lane>/<gen>`：最后两段是 lane 与代次。
    const lane = decodeURIComponent(parts[parts.length - 2] ?? "");
    const genText = decodeURIComponent(parts[parts.length - 1] ?? "");
    if (!lane || !/^\d+$/.test(genText)) {
      throw new ApiError(API_CODE.bad_request, "历史详情需提供 lane 与代次：/api/history/<lane>/<gen>");
    }
    const rec = HistoryQueryService.of().readHistoryFold(root, lane, genText);
    if (!rec) throw new DomainError(FUNCTION_CODE.target_missing, `未找到 ${lane} 第 ${genText} 代的摘要`);
    BoardHttp.of().sendJson(ctx, HistoryQueryService.of().foldEnvelope(rec));
  }
}


// 路由表项：路径与准入条件集中在文件末尾，分发表的顺序由 http.ts 的 boardRoutes 决定。
export const handleHistoryListRoute: RouteDef = {
  path: "/api/history",
  exact: true,
  method: "GET",
  handler: HistoryApi.of().handleHistory
};

export const handleHistoryRoute: RouteDef = {
  path: "/api/history/search",
  exact: true,
  method: "GET",
  handler: HistoryApi.of().handleHistory
};

export const handleHistoryDetailRoute: RouteDef = {
  path: "/api/history/:lane/:gen",
  exact: false,
  method: "GET",
  handler: HistoryApi.of().handleHistoryDetail
};
