/** 看板命令路由：将 HTTP 请求翻译成命令调用。
 *  只做收发与入参校验，业务在 `service/board`；失败抛四类异常由入口 `fail` 映射，本文件不写状态码。 */

import type {RouteDef} from "../RouteDef";
import {BoardCtx} from "../../../service/board/BoardTypes";
import {BoardHttp} from "../BoardHttp";
import {CacheService} from "../../../service/board/CacheService";
import {CommandExecService} from "../../../service/board/command/CommandExecService";
import {CommandRouterService} from "../../../service/board/command/CommandRouterService";

export class CommandApi {
  private static instance: CommandApi | null = null;

  static of(): CommandApi {
    return (CommandApi.instance ??= new CommandApi());
  }

  // 关停、重启、模型设定与指令追加。
  handleCapitalistCommand(ctx: BoardCtx): void {
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const target = CommandExecService.of().commandTargetOf(ctx.opts.root, body.root);
    BoardHttp.of().sendJson(ctx, CommandExecService.of().runBoardCommand(target, body));
  }

  /*
   * 命令执行完毕后再清除一次缓存：请求进入时的写钩子已清除过一次，但命令本身可能持续数百毫秒，
   * 期间看板轮询会将命令执行前的记录重新写入缓存（`/api/threads` 的 TTL 为 4000 ms）。
   * 若不清除，前端在命令结束后首次刷新仍会读到旧列表。
   */
  handleCommand(ctx: BoardCtx): void {
    const body = CommandRouterService.of().runCommand(ctx.opts.root, ctx.body);
    CacheService.of().invalidateBoardCaches(ctx.cachedView);
    BoardHttp.of().sendJson(ctx, body);
  }

  // 与其他命令共用同一条 Service 出口，路由不读记录、不判状态。
  handleConfirmDispatch(ctx: BoardCtx): void {
    const parsed = (ctx.body ?? {}) as { id?: string };
    const body = CommandRouterService.of().runCommand(ctx.opts.root, {action: "confirm-dispatch", id: parsed.id});
    CacheService.of().invalidateBoardCaches(ctx.cachedView);
    BoardHttp.of().sendJson(ctx, body);
  }
}


// 路由表项：路径与准入条件集中在文件末尾，分发表的顺序由 http.ts 的 boardRoutes 决定。
export const handleCapitalistCommandRoute: RouteDef = {
  path: "/api/capitalist-command",
  exact: true,
  method: "POST",
  localOnly: "all",
  body: "control",
  handler: CommandApi.of().handleCapitalistCommand
};

export const handleCommandRoute: RouteDef = {
  path: "/api/command",
  exact: true,
  method: "POST",
  localOnly: "all",
  body: "command",
  handler: CommandApi.of().handleCommand
};

export const handleConfirmDispatchRoute: RouteDef = {
  path: "/api/confirm-dispatch",
  exact: true,
  method: "POST",
  localOnly: "all",
  body: "control",
  handler: CommandApi.of().handleConfirmDispatch
};
