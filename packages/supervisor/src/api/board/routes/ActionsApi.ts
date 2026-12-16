/** 看板写操作路由：未建单指令处置、记忆增删改、上下文窗口与监工唤醒。
 * 只做请求体形状与作用域默认值，判定在 service/board 的 chatOps 与 view/settings，只读视图在 view/views。 */

import type {RouteDef} from "../RouteDef";
import type {BoardCtx} from "../../../service/board/BoardTypes";
import {ParseUtils} from "../../../kernel/util/ParseUtils";
import {BoardHttp} from "../BoardHttp";
import {MessageSnapshotService} from "../../../service/board/message/MessageSnapshotService";
import {MemoryModel} from "../../../model/record/MemoryModel";
import {ChatSettleService} from "../../../service/board/chat/ChatSettleService";
import {ChatOpsService} from "../../../service/board/chat/ChatOpsService";
import {SettingsService} from "../../../service/board/view/SettingsService";

export class ActionsApi {
  private static instance: ActionsApi | null = null;

  static of(): ActionsApi {
    return (ActionsApi.instance ??= new ActionsApi());
  }

  // 请求体内容以文件为准，本处理器仅唤醒监工。
  handleMq(ctx: BoardCtx): Promise<void> {
    return new Promise((resolve) => {
      ctx.req.resume();
      ctx.req.on("end", () => {
        try {
          ctx.opts.onMq?.();
        } catch {
        }
        BoardHttp.of().sendJson(ctx, {ok: true});
        resolve();
      });
    });
  }

  handleUnhandled(ctx: BoardCtx): void {
    if (ctx.req.method !== "POST") {
      const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
      BoardHttp.of().sendJson(ctx, {ok: true, root, items: ChatSettleService.of().listUnhandled(root)});
      return;
    }
    const done = ChatOpsService.of().unhandledAction(ctx.opts.root, (ctx.body ?? {}) as Record<string, unknown>);
    BoardHttp.of().sendJson(ctx, {
      ok: true,
      root: done.root,
      msg_id: done.msg_id,
      directive: done.directive,
      items: done.items,
    });
  }

  handleMemory(ctx: BoardCtx): void {
    if (ctx.req.method !== "POST") {
      const root = MessageSnapshotService.of().rootFromUrl(ctx.url, ctx.opts.root);
      BoardHttp.of().sendJson(ctx, {ok: true, root, ...MemoryModel.of().memorySnapshot(root)});
      return;
    }
    const done = ChatOpsService.of().memoryAction(ctx.opts.root, (ctx.body ?? {}) as Record<string, unknown>);
    BoardHttp.of().sendJson(ctx, {ok: true, root: done.root, id: done.id, ...done.snapshot});
  }

  handleCtxWindow(ctx: BoardCtx): void {
    // 作用域：supervisor 为监工自身，default 为全局默认，其余按工作进程所属任务归并；监工与各任务互不影响。
    const scopeOfQuery = (): string => BoardHttp.of().queryText(ctx, "scope") ?? "supervisor";
    if (ctx.req.method !== "POST") {
      BoardHttp.of().sendJson(ctx, SettingsService.of().ctxWindowView(ctx.opts.root, scopeOfQuery()));
      return;
    }
    const body = (ctx.body ?? {}) as { window?: unknown; force?: boolean; scope?: string };
    const scope = ParseUtils.asText(body.scope) ?? scopeOfQuery();
    BoardHttp.of().sendJson(ctx, SettingsService.of().setCtxWindow(ctx.opts.root, {
      window: body.window,
      scope,
      force: body.force === true
    }));
  }
}


// 路由表项：路径与准入条件集中在文件末尾，分发表的顺序由 http.ts 的 boardRoutes 决定。
export const handleMqRoute: RouteDef = {
  path: "/api/mq",
  exact: true,
  method: "POST",
  localOnly: "all",
  handler: ActionsApi.of().handleMq
};

export const handleUnhandledRoute: RouteDef = {
  path: "/api/unhandled",
  exact: true,
  method: "GET|POST",
  localOnly: "write",
  body: "control",
  handler: ActionsApi.of().handleUnhandled
};

export const handleMemoryRoute: RouteDef = {
  path: "/api/memory",
  exact: true,
  method: "GET|POST",
  localOnly: "write",
  body: "prose",
  handler: ActionsApi.of().handleMemory
};

export const handleCtxWindowRoute: RouteDef = {
  path: "/api/ctx-window",
  exact: true,
  method: "GET|POST",
  localOnly: "all",
  body: "control",
  handler: ActionsApi.of().handleCtxWindow
};
