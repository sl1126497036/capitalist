/** 看板服务的公共类型：启动参数、服务句柄、单次请求上下文。只有类型，无实现。 */

import type {IncomingMessage, Server, ServerResponse} from "node:http";


export interface ServeOptions {
  root: string;
  port?: number | undefined;
  host?: string | undefined;
  maxPortTries?: number;
  newKey?: boolean;
  // 安全模式：校验访问 key。默认关闭。
  secure?: boolean | undefined;
  /**
   * 宿主令牌，启动监工时一次性传入，仅在内存持有。
   *
   * 监工进程通常无法获取宿主登录态文件的读取权限（桌面端对本机文件访问单独授权）。
   * 返回空值将导致对话通道与工作进程同时认证失败；由启动方传入时不再读取文件。
   */
  token?: string | undefined;
  out?: (line: string) => void;
  onMq?: () => void;
}


export interface Served {
  server: Server;
  url: string;
  port: number;
  close: () => void;
}


/**
 * 短时视图缓存。
 *
 * `clear` 置于函数上而不单独增加 ctx 字段：路由分发处均需手写
 * `{ req, res, url, opts, cachedView }`，新增字段将涉及二十处调用点；
 * 置于已有对象上，写动作调用 `ctx.cachedView.clear()`。
 */
export type CachedView = (<T>(key: string, ttlMs: number, build: () => T) => T) & { clear: () => void };


// 单次请求的共享上下文：路由函数仅从共享上下文获取依赖。
export interface BoardCtx {
  req: IncomingMessage;
  res: ServerResponse;
  url: string;
  opts: ServeOptions;
  // 短时视图缓存：同一轮轮询里多个视图只计算一次。
  cachedView: CachedView;
  /**
   * 已解析的请求体，由入口按路由声明的上限级别写入。
   *
   * 路由不再自行挂载 `data` / `end`，读取 `ctx.body` 即可；不需要请求体的接口保持 `undefined`。
   */
  body?: unknown;
}
