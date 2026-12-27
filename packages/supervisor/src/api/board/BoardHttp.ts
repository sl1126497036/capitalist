/**
 * 看板 HTTP 的请求与响应唯一入口：`sendJson` 统一发出 JSON 响应，`readJsonBody` 统一读取请求体，`parseQuery` 统一解析查询串。
 *  请求体上限分级集中声明，路由只传级别名；错误响应只由 `fail` 生成，状态码从 `ERROR_SPEC` 查表。
 *  只依赖 Node 内置与 kernel 区异常类型，不引第三方包。
 */

import {API_CODE, ApiError, AppError, ERROR_SPEC} from "../../kernel/Errors";

import {ParseUtils, type NumberOpts} from "../../kernel/util/ParseUtils";

import {TextUtils} from "../../kernel/util/TextUtils";

import {BoardAuth} from "./BoardAuth";

import type {BoardCtx} from "../../service/board/BoardTypes";

import {BODY_LIMIT, type BodyTier, type RouteDef} from "./RouteDef";

import {handleAskDecisionRoute, handleAskDismissRoute, handleAsksRoute} from "./routes/AsksApi";

import {ChatApi, handleCapitalistChatRoute} from "./routes/ChatApi";

import {handleCapitalistCommandRoute, handleCommandRoute, handleConfirmDispatchRoute} from "./routes/CommandApi";

import {handleAttachmentRoute, handleAttachmentsRoute, handleFsListRoute, handleUploadRoute} from "./routes/FilesApi";

import {handleGuardDecisionRoute, handleGuardHistoryRoute, handleGuardRoute} from "./routes/GuardApi";

import {handleHistoryDetailRoute, handleHistoryListRoute, handleHistoryRoute} from "./routes/HistoryApi";

import {handleSkillsRoute} from "./routes/SkillsApi";

import {handleThreadMessageRoute, handleThreadsRoute} from "./routes/ThreadsApi";

import {handleCtxWindowRoute, handleMemoryRoute, handleMqRoute, handleUnhandledRoute} from "./routes/ActionsApi";

import {
  handleAlertsRoute,
  handleCapitalistEventsRoute,
  handleForestRoute,
  handleMetricsRoute,
  handleModelsRoute,
  handleOverviewRoute,
  handleStateRoute,
  handleSupervisorRoute,
  handleSupervisorSelfRoute,
  handleTasksRoute,
  handleUsageRoute
} from "./routes/ViewsApi";


// JSON 响应的固定头：成功与失败同一份，错误体不会被缓存。
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
} as const;


export interface SendOpts {
  // 额外响应头，如 405 的 allow。
  headers?: Record<string, string>;
  // 响应体里额外并入的字段。
  extra?: Record<string, unknown>;
}


export interface ReadJsonOpts {
  // 空体处理：object（默认，返回 {}）或 reject（抛 bad_request“请求体为空”）。
  empty?: "object" | "reject";
}


/**
 * 一条路由：协议层校验（方法、来源、请求体上限级别）均由分发前置按声明执行。
 *
 * 六字段与架构稿 6.3 一致；`exact` 恒为 true，保留字段是为了让“精确匹配”可被断言，
 * 不靠约定。处理器只做业务，不再自行校验来源、访问 key 或方法。
 */
export type {RouteDef} from "./RouteDef";


// 装配处注入的两项：SSE 依赖服务实例闭包，写后清除缓存是 board 模块的写入口。
export interface BoardRouteDeps {
  stream: (ctx: BoardCtx) => void;
  onWrite: () => void;
}


// 405 的 allow 头：GET 表项只写 `GET`（HEAD 由 GET 隐含），双方法写 `GET, POST`（不写 `GET|POST`）。
const ALLOW_OF: Record<RouteDef["method"], string> = {
  GET: "GET",
  POST: "POST",
  "GET|POST": "GET, POST",
};


// 405 文案：三段与拆分前一致。
const METHOD_TEXT: Record<RouteDef["method"], string> = {
  GET: "只支持 GET",
  POST: "只接受 POST",
  "GET|POST": "只接受 GET / POST",
};

export class BoardHttp {
  private static instance: BoardHttp | null = null;

  static of(): BoardHttp {
    return (BoardHttp.instance ??= new BoardHttp());
  }

  // 统一的 JSON 响应：写头 + 序列化，避免每个路由重复三行样板。
  sendJson(ctx: BoardCtx, body: unknown, code = 200, opts: SendOpts = {}): void {
    ctx.res.writeHead(code, {...JSON_HEADERS, ...(opts.headers ?? {})});
    ctx.res.end(JSON.stringify(body));
  }

  // 非四类异常归一为 `internal`；已是四类异常则原样保留。
  appErrorOf(err: unknown): AppError {
    if (err instanceof AppError) return err;
    return new ApiError(API_CODE.internal, "服务内部错误", {detail: TextUtils.errText(err), cause: err});
  }

  /**
   * 全看板唯一的异常到 HTTP 响应与错误体的映射。
   *
   * 状态码只从 `ERROR_SPEC` 取；响应体固定 `{ ok:false, error, code, scope, detail? }`，
   * 既有字段（`limit`、`supported`）经 `extra` 原样并入。
   * 头已发出时（SSE 已开始）不能再改状态码，只补一帧流内错误事件后结束。
   */
  fail(ctx: BoardCtx, err: unknown): void {
    const e = BoardHttp.of().appErrorOf(err);
    const spec = ERROR_SPEC[e.code];
    if (ctx.res.headersSent) {
      const type = String(ctx.res.getHeader("content-type") ?? "");
      if (type.includes("text/event-stream")) {
        try {
          ctx.res.write(`data: ${JSON.stringify({kind: "error", code: e.code, scope: e.scope, text: e.message})}\n\n`);
        } catch {
        }
      }
      try {
        ctx.res.end();
      } catch {
      }
      return;
    }
    BoardHttp.of().sendJson(
      ctx,
      {
        ok: false,
        error: e.message,
        code: e.code,
        scope: e.scope,
        ...(e.detail ? {detail: e.detail} : {}),
        ...e.extra,
      },
      spec.status,
      {headers: e.headers},
    );
  }

  /**
   * 读取并解析 JSON 请求体。
   *
   * 失败一律抛 `ApiError`，由入口的单一 catch 映射到响应：
   * 超限 `payload_too_large`、非法 JSON 与空体 `bad_request`。
   * 回调形态已废弃（回调内的异常无法进入单一 catch），路由改为 `await readJsonBody(...)`。
   */
  async readJsonBody<T = Record<string, unknown>>(
    ctx: BoardCtx,
    tier: BodyTier,
    opts: ReadJsonOpts = {},
  ): Promise<T> {
    const limit = BODY_LIMIT[tier];
    const tooLarge = (): ApiError =>
      new ApiError(API_CODE.payload_too_large, `请求体过大（上限 ${limit} 字节）`, {extra: {limit}});
    /*
     * 头部已声明长度时先判再读：不必收完请求体即可拒绝。
     * 先返回响应，`finish` 之后断开连接，客户端能读到 413 而不是 ECONNRESET。
     */
    const declared = Number(ctx.req.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared > limit) {
      ctx.res.once("finish", () => ctx.req.destroy());
      throw tooLarge();
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let oversize = false;
    await new Promise<void>((resolve) => {
      ctx.req.on("data", (chunk: Buffer) => {
        if (oversize) return;
        // 上限按字节：`byteLength` 求和，不是 UTF-16 码元长度。
        bytes += chunk.byteLength;
        if (bytes > limit) {
          oversize = true;
          // 分块传输没有长度可判：清空已缓存分块，剩余数据读空，`end` 时返回 413。
          chunks.length = 0;
          ctx.req.resume();
          return;
        }
        chunks.push(chunk);
      });
      ctx.req.on("end", resolve);
      ctx.req.on("error", resolve);
    });
    if (oversize) throw tooLarge();
    const raw = Buffer.concat(chunks).toString("utf8");
    if (!raw.trim()) {
      if (opts.empty === "reject") throw new ApiError(API_CODE.bad_request, "请求体为空");
      return {} as T;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new ApiError(API_CODE.bad_request, "请求体不是合法 JSON");
    }
  }

  // 查询串解析：缺少 `?` 时返回空表，调用方不必再判 null。
  parseQuery(ctx: BoardCtx): URLSearchParams {
    const q = ctx.url.indexOf("?");
    return new URLSearchParams(q < 0 ? "" : ctx.url.slice(q + 1));
  }

  // 查询串取文本：缺失与全空白均按未提供处理。
  queryText(ctx: BoardCtx, key: string): string | undefined {
    return ParseUtils.asText(BoardHttp.of().parseQuery(ctx).get(key));
  }

  // 查询串取数字（允许小数）：区间规则同 `kernel/parse`。
  queryNumber(ctx: BoardCtx, key: string, opts: NumberOpts = {}): number | undefined {
    return ParseUtils.asNumber(BoardHttp.of().parseQuery(ctx).get(key), opts);
  }

  // 查询串取整数：区间与默认规则同 `kernel/parse`，路由不再各写一遍。
  queryInt(ctx: BoardCtx, key: string, opts: NumberOpts = {}): number | undefined {
    return ParseUtils.asInt(BoardHttp.of().parseQuery(ctx).get(key), opts);
  }

  // 读方法判定：GET 与 HEAD 视为读请求。
  isReadMethod(method: string | undefined): boolean {
    return method === "GET" || method === "HEAD";
  }

  // 表项是否要求本机来源。`write` 只约束非读方法。
  private localOnlyHit(route: RouteDef | null, method: string | undefined): boolean {
    if (!route?.localOnly) return false;
    if (route.localOnly === "write" && BoardHttp.of().isReadMethod(method)) return false;
    return true;
  }

  private methodAllowed(route: RouteDef, method: string | undefined): boolean {
    if (route.method === "GET|POST") return method === "GET" || method === "HEAD" || method === "POST";
    if (route.method === "GET") return method === "GET" || method === "HEAD";
    return method === "POST";
  }

  /**
   * 路径匹配：精确路由全等；动态路由按段对齐，`:` 开头的段匹配非空一段。
   *
   * 动态段目前只有历史详情用（`/api/history/<lane>/<gen>`）。
   */
  private pathMatches(route: RouteDef, path: string): boolean {
    if (route.exact) return route.path === path;
    const want = route.path.split("/");
    const got = path.split("/");
    if (want.length !== got.length) return false;
    for (let i = 0; i < want.length; i += 1) {
      const seg = want[i] ?? "";
      const val = got[i] ?? "";
      if (seg.startsWith(":")) {
        if (!val) return false;
        continue;
      }
      if (seg !== val) return false;
    }
    return true;
  }

  /**
   * 路由表
   *
   * 表只描述准入；入参校验、路径越界防护、任务根白名单仍在各自处理器。
   * 每条的路径与准入条件写在 routes/*.ts 的路由表项里，新增接口在分发表加一行。
   */
  boardRoutes(deps: BoardRouteDeps): RouteDef[] {
    return [
      {path: "/stream", exact: true, method: "GET", handler: deps.stream},
      handleTasksRoute,
      handleForestRoute,
      handleMetricsRoute,
      handleUsageRoute,
      handleModelsRoute,
      handleFsListRoute,
      handleSkillsRoute,
      handleGuardDecisionRoute,
      handleGuardHistoryRoute,
      handleGuardRoute,
      handleAsksRoute,
      handleAskDecisionRoute,
      handleAskDismissRoute,
      handleOverviewRoute,
      handleStateRoute,
      handleMqRoute,
      handleAttachmentsRoute,
      handleThreadsRoute,
      handleThreadMessageRoute,
      handleHistoryListRoute,
      handleHistoryRoute,
      handleHistoryDetailRoute,
      handleCommandRoute,
      handleCtxWindowRoute,
      handleAlertsRoute,
      handleSupervisorSelfRoute,
      handleCapitalistEventsRoute,
      handleCapitalistCommandRoute,
      handleConfirmDispatchRoute,
      handleMemoryRoute,
      handleUnhandledRoute,
      handleSupervisorRoute,
      handleCapitalistChatRoute,
      handleUploadRoute,
      handleAttachmentRoute,
      {
        path: "/health",
        exact: true,
        method: "GET",
        handler: (ctx) => {
          ctx.res.writeHead(200, {"content-type": "text/plain; charset=utf-8"});
          ctx.res.end("ok");
        },
      },
    ];
  }

  /**
   * 分发前置：五步鉴权 + 路由匹配 + 调用处理器，返回是否已处理。
   *
   * 顺序固定：回环或同源 → 安全模式访问 key → 客户端标识 → 方法 → 路由匹配。
   * 路由表查询在五步之前完成（第 1 步读 `localOnly`、第 4 步读 `method`），属纯查询，
   * 不写响应、不抛出协议错误，不计入判定步骤。
   * 失败只抛 `ApiError`，错误体由装配处的唯一 catch 交给 `fail`；302/401 就地写完。
   */
  async handleBoardRequest(
    ctx: BoardCtx,
    routes: RouteDef[],
    deps: BoardRouteDeps,
  ): Promise<boolean> {
    const path = TextUtils.pathname(ctx.url);
    // 精确命中优先；动态路由只在精确表项均不匹配时参与。
    const route = routes.find((r) => r.exact && r.path === path) ?? routes.find((r) => BoardHttp.of().pathMatches(r, path)) ?? null;

    // 1. 回环或同源：仅本机表项先判，再对所有请求判同源。
    if (BoardHttp.of().localOnlyHit(route, ctx.req.method) && !BoardAuth.of().isLoopback(ctx)) {
      throw new ApiError(API_CODE.not_local, "接口只接受本机回环地址");
    }
    if (!BoardAuth.of().sameOrigin(ctx.req)) {
      throw new ApiError(API_CODE.not_local, "来源不匹配");
    }

    // 2. 安全模式访问 key：302 跳转与 401 已就地写完，视为已处理。
    if (!BoardAuth.of().checkBoardKey(ctx)) return true;

    // 3. 客户端标识：数据接口要求自定义头，`/stream` 与图片 GET 例外。
    if (BoardAuth.of().isDataPath(path) && !BoardAuth.of().hasClientHeader(ctx.req, ctx.url) && !BoardAuth.of().isImageGet(ctx.req, ctx.url)) {
      throw new ApiError(API_CODE.not_local, "缺少客户端标识头 x-capitalist-client");
    }

    // 4. 方法：未命中时没有对象可判，落到第 5 步。
    if (route && !BoardHttp.of().methodAllowed(route, ctx.req.method)) {
      throw new ApiError(API_CODE.method_not_allowed, METHOD_TEXT[route.method], {
        headers: {allow: ALLOW_OF[route.method]},
      });
    }

    // 5. 路由匹配：`/api/*` 回 404，其余交装配处走静态兜底。
    if (!route) {
      if (path.startsWith("/api/")) throw new ApiError(API_CODE.not_found_route, "接口不存在");
      return false;
    }

    // 写请求清除缓存：被 405/404 拒绝的请求不清除（未修改任何数据）。
    if (!BoardHttp.of().isReadMethod(ctx.req.method) && path.startsWith("/api/")) deps.onWrite();
    if (route.body && ctx.req.method === "POST") {
      ctx.body = await BoardHttp.of().readJsonBody(ctx, route.body, route.empty ? {empty: route.empty} : {});
    }
    await route.handler(ctx);
    return true;
  }
}
