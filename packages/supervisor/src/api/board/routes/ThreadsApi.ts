/**
 * 看板路由处理：将 HTTP 请求翻译成视图与命令调用。
 *
 * 只做收发与入参校验，业务逻辑在 threads / views / commands 各层。
 */

import {ThreadPageService} from "../../../service/board/thread/ThreadPageService";
import type {RouteDef} from "../RouteDef";
import type {BoardCtx} from "../../../service/board/BoardTypes";
import {ParseUtils} from "../../../kernel/util/ParseUtils";
import {BoardHttp} from "../BoardHttp";
import {API_CODE, ApiError} from "../../../kernel/Errors";
import {TakeoverModel} from "../../../model/dispatch/TakeoverModel";
import {BalanceService} from "../../../service/usage/BalanceService";
import {MessageSnapshotService, LIMITS as SNAPSHOT_LIMITS} from "../../../service/board/message/MessageSnapshotService";
import {ThreadsService} from "../../../service/board/thread/ThreadsService";
import {ThreadFlowService} from "../../../service/board/thread/ThreadFlowService";

export class ThreadsApi {
  private static instance: ThreadsApi | null = null;

  static of(): ThreadsApi {
    return (ThreadsApi.instance ??= new ThreadsApi());
  }

  handleThreads(ctx: BoardCtx): void {
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    const limit = BoardHttp.of().queryInt(ctx, "limit", {min: 1, max: 500}) ?? SNAPSHOT_LIMITS.threadPageLimit;
    const page = ctx.cachedView(`threads:${root}:${limit}`, 4000, () => ThreadPageService.of().buildThreadsPage(root, limit));
    const now = new Date().toISOString();
    const balance = BalanceService.of().balanceView(root);
    BoardHttp.of().sendJson(ctx, {
      serverTime: now,
      lastUpdated: now,
      root,
      takeover: TakeoverModel.of().activeTakeover(root),
      ...page.totals,
      credit: balance.credit,
      credit_used: balance.credit_used,
      credit_left: balance.credit,
      credit_unit: balance.credit_unit,
      credit_at: balance.at,
      credit_source: balance.source,
      credit_stale: balance.stale,
      balance,
      credit_unavailable_reason: balance.reason,
      file_locks: ThreadFlowService.of().buildLockView(root),
      total: page.total,
      truncated: page.truncated,
      counts: page.counts,
      // 与 threads 取自同一份页面快照：前端等待暂停/恢复同步时，gate 与行状态保持一致。
      gate: page.gate,
      threads: page.threads,
    });
  }

  // 单条会话的消息流，含工作进程会话
  handleThreadMessage(ctx: BoardCtx): void {
    const q = BoardHttp.of().parseQuery(ctx);
    const id = ParseUtils.asId(q.get("id"));
    if (!id) throw new ApiError(API_CODE.bad_request, "缺少 id 参数");
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    const limit = BoardHttp.of().queryInt(ctx, "limit", {min: 1, max: 2000}) ?? 400;
    const since = ParseUtils.asSince(q.get("since")) ?? 0;
    const detail = ThreadFlowService.of().buildThreadDetail(root, id, q.get("shard") ?? "", {limit, since});
    BoardHttp.of().sendJson(ctx, {
      serverTime: new Date().toISOString(),
      root,
      id,
      since: detail.since,
      total: detail.total,
      truncated: detail.truncated,
      next_since: detail.next_since,
      messages: detail.messages,
    });
  }
}


// 路由表项：路径与准入条件集中在文件末尾，分发表的顺序由 http.ts 的 boardRoutes 决定。
export const handleThreadsRoute: RouteDef = {
  path: "/api/threads",
  exact: true,
  method: "GET",
  handler: ThreadsApi.of().handleThreads
};

export const handleThreadMessageRoute: RouteDef = {
  path: "/api/thread",
  exact: true,
  method: "GET",
  handler: ThreadsApi.of().handleThreadMessage
};
