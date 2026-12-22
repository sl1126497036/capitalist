/** 看板只读视图路由：任务、森林、指标、概览、用量、告警、监工状态、事件、模型与状态快照。
 *  只做入参解析与响应写出，装配在 `service/board`；抛出的四类异常由入口 `fail` 映射。写操作在 `CommandActionsService`。 */

import type {RouteDef} from "../RouteDef";
import type {BoardCtx} from "../../../service/board/BoardTypes";
import {BoardHttp} from "../BoardHttp";
import {ParseUtils} from "../../../kernel/util/ParseUtils";
import {API_CODE, ApiError} from "../../../kernel/Errors";
import {ForestBuilder} from "../../../service/board/view/ForestBuilder";
import {CmdContextService} from "../../../service/board/command/CmdContextService";
import {OverviewService} from "../../../service/board/view/OverviewService";
import {MessageSnapshotService} from "../../../service/board/message/MessageSnapshotService";
import {SettingsService} from "../../../service/board/view/SettingsService";
import {SourcesService} from "../../../service/board/message/SourcesService";
import {ViewsService} from "../../../service/board/view/ViewsService";
import {WorkersModel} from "../../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {UsageService} from "../../../service/usage/UsageService";
import {SupervisorLogService} from "../../../service/board/message/SupervisorLogService";

export class ViewsApi {
  private static instance: ViewsApi | null = null;

  static of(): ViewsApi {
    return (ViewsApi.instance ??= new ViewsApi());
  }

  handleTasks(ctx: BoardCtx): void {
    const tasks = ctx.cachedView(`tasks:${ctx.opts.root}`, 4000, () => ViewsService.of().buildTaskSummaries(SourcesService.of().listTaskRoots(ctx.opts.root)));
    BoardHttp.of().sendJson(ctx, {serverTime: new Date().toISOString(), tasks});
  }

  handleForest(ctx: BoardCtx): void {
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    const view = ForestBuilder.of().build(root, CmdContextService.of().forestNoOf(root));
    BoardHttp.of().sendJson(ctx, {serverTime: new Date().toISOString(), ...view});
  }

  handleMetrics(ctx: BoardCtx): void {
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    const metrics = ctx.cachedView(`metrics:${root}`, 4000, () => ViewsService.of().buildMetrics(root));
    BoardHttp.of().sendJson(ctx, {serverTime: new Date().toISOString(), root, ...metrics});
  }

  handleOverview(ctx: BoardCtx): void {
    const roots = SourcesService.of().listTaskRoots(ctx.opts.root);
    const fresh = BoardHttp.of().parseQuery(ctx).has("fresh");
    // 响应体是已序列化的字符串（按体积裁剪过），经 sendJson 会再包一层引号，因此不走统一入口。
    ctx.res.writeHead(200, {"content-type": "application/json; charset=utf-8", "cache-control": "no-store"});
    ctx.res.end(OverviewService.of().overviewJson(roots, fresh));
  }

  handleUsage(ctx: BoardCtx): void {
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    const ledger = ctx.cachedView(`usage:${root}`, 3000, () => UsageService.of().buildUsageLedger(root));
    const titles = new Map(DispatchReadsModel.of().readDispatches(root).map((d) => [d.id, MessageSnapshotService.of().dispatchTitle(d)] as const));
    const byDispatch = ledger.by_dispatch.map((r) => ({...r, title: titles.get(r.id) ?? ""}));
    BoardHttp.of().sendJson(ctx, {
      serverTime: new Date().toISOString(),
      root,
      ...ledger,
      by_dispatch: byDispatch,
    });
  }

  handleAlerts(ctx: BoardCtx): void {
    const lvlParam = BoardHttp.of().queryText(ctx, "level");
    const level = lvlParam === "P0" || lvlParam === "P1" || lvlParam === "P2" ? lvlParam : undefined;
    const limit = BoardHttp.of().queryInt(ctx, "limit", {min: 1});
    const sinceRaw = BoardHttp.of().queryText(ctx, "since") ?? "";
    const since: number | string | undefined = ParseUtils.asSince(sinceRaw) ?? (sinceRaw || undefined);
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    BoardHttp.of().sendJson(ctx, {
      serverTime: new Date().toISOString(), ...ViewsService.of().alertsPayload(root, {
        level,
        limit,
        since
      })
    });
  }

  handleSupervisor(ctx: BoardCtx): void {
    const view = ctx.cachedView(`supervisorview:${ctx.opts.root}`, 1200, () => ViewsService.of().buildSupervisorStatus(ctx.opts.root));
    BoardHttp.of().sendJson(ctx, {serverTime: new Date().toISOString(), ...view});
  }

  handleSupervisorSelf(ctx: BoardCtx): void {
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    const view = ctx.cachedView(`supervisorstatus:${root}`, 1500, () => ViewsService.of().buildSupervisorStatus(root));
    BoardHttp.of().sendJson(ctx, {serverTime: new Date().toISOString(), root, ...view});
  }

  handleCapitalistEvents(ctx: BoardCtx): void {
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    // limit=0 表示按 hours 时间窗返回全部消息；未传时保留 120 条兜底，供只取少量消息的调用使用。
    const limit = BoardHttp.of().queryInt(ctx, "limit", {min: 0}) ?? 120;
    // hours 未提供时按 6 小时处理，传入 0 表示不限；解析失败时按未提供处理。
    const hours = BoardHttp.of().queryNumber(ctx, "hours", {min: 0});
    const log = SupervisorLogService.of().buildSupervisorLog(root, {limit, ...(hours === undefined ? {} : {hours})});
    BoardHttp.of().sendJson(ctx, {serverTime: new Date().toISOString(), root, ...log});
  }

  handleModels(ctx: BoardCtx): void {
    const q = BoardHttp.of().parseQuery(ctx);
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    const view = SettingsService.of().modelsView(root, q.get("fresh") === "1");
    BoardHttp.of().sendJson(ctx, {root, ...view});
  }

  handleState(ctx: BoardCtx): void {
    const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
    const snap = ctx.cachedView(`snapshot:${root}`, 4000, () => MessageSnapshotService.of().buildSnapshot(root));
    // 响应体是已按字节裁剪的序列化字符串，经 sendJson 会再包一层引号，因此不走统一入口。
    ctx.res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    ctx.res.end(ViewsService.of().fitState(snap));
  }
}


// 路由表项：路径与准入条件集中在文件末尾，分发表的顺序由 http.ts 的 boardRoutes 决定。
export const handleTasksRoute: RouteDef = {
  path: "/api/tasks",
  exact: true,
  method: "GET",
  handler: ViewsApi.of().handleTasks
};

export const handleForestRoute: RouteDef = {
  path: "/api/forest",
  exact: true,
  method: "GET",
  handler: ViewsApi.of().handleForest
};

export const handleMetricsRoute: RouteDef = {
  path: "/api/metrics",
  exact: true,
  method: "GET",
  handler: ViewsApi.of().handleMetrics
};

export const handleOverviewRoute: RouteDef = {
  path: "/api/overview",
  exact: true,
  method: "GET",
  handler: ViewsApi.of().handleOverview
};

export const handleUsageRoute: RouteDef = {
  path: "/api/usage",
  exact: true,
  method: "GET",
  handler: ViewsApi.of().handleUsage
};

export const handleAlertsRoute: RouteDef = {
  path: "/api/alerts",
  exact: true,
  method: "GET",
  handler: ViewsApi.of().handleAlerts
};

export const handleSupervisorRoute: RouteDef = {
  path: "/api/supervisor",
  exact: true,
  method: "GET",
  handler: ViewsApi.of().handleSupervisor
};

export const handleSupervisorSelfRoute: RouteDef = {
  path: "/api/supervisor/self",
  exact: true,
  method: "GET",
  handler: ViewsApi.of().handleSupervisorSelf
};

export const handleCapitalistEventsRoute: RouteDef = {
  path: "/api/capitalist-events",
  exact: true,
  method: "GET",
  handler: ViewsApi.of().handleCapitalistEvents
};

export const handleModelsRoute: RouteDef = {
  path: "/api/models",
  exact: true,
  method: "GET",
  handler: ViewsApi.of().handleModels
};

export const handleStateRoute: RouteDef = {
  path: "/api/state",
  exact: true,
  method: "GET",
  handler: ViewsApi.of().handleState
};
