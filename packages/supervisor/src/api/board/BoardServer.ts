/**
 * 看板 HTTP 服务：鉴权、路由分发、SSE、端口占用回收。
 *
 * 分层为 index → routes/ → service/board 的 view、thread、command → message → 基础设施模块。
 * 子模块不反向引用本文件；新增接口归入 routes/ 现有文件，只需在分发表增加一行。
 */

import {ServerResponse, createServer, IncomingMessage} from "node:http";

import {TextUtils} from "../../kernel/util/TextUtils";

import {CacheService} from "../../service/board/CacheService";

import {BoardAuth} from "./BoardAuth";

import {LifecycleService} from "../../service/board/LifecycleService";

import {MessageSnapshotService} from "../../service/board/message/MessageSnapshotService";

import {ThreadTailService} from "../../service/board/message/ThreadTailService";

import {AssetsService} from "../../service/board/AssetsService";

import {BoardHttp} from "./BoardHttp";

import type {ServeOptions, Served, BoardCtx} from "../../service/board/BoardTypes";


/*
 * 导出面与拆分前 board.ts 对齐：CLI 与测试按导出名称引用，入口只做汇总。
 *
 * 实现分散在子模块，本文件不承载业务。
 */


export type {
  BoardAsk,
  BoardDispatch,
  BoardDiagnosis,
  BoardEvent,
  BoardSnapshot,
  BoardWorker,
  ThreadKind,
  ThreadMessage,
  ThreadRole,
  ThreadSummary
} from "../../service/board/message/MessageSnapshotService";

export {MessageSnapshotService} from "../../service/board/message/MessageSnapshotService";


export type {ThreadCost, ThreadCostRow} from "../../service/board/view/StatsService";

export {StatsService} from "../../service/board/view/StatsService";


export type {
  AlertItem, AlertLevel, AlertQuery, BoardMetrics, SupervisorState, SupervisorStatusView, RootOverview
} from "../../service/board/view/ViewsService";

export {ViewsService} from "../../service/board/view/ViewsService";


export type {TaskBucket, TaskCounts} from "../../service/board/thread/ThreadsService";

export {ThreadsService} from "../../service/board/thread/ThreadsService";


export {MessageStreamService} from "../../service/board/message/MessageStreamService";

export {ClearByBucketService} from "../../service/board/thread/ClearByBucketService";

export {CommandRouterService} from "../../service/board/command/CommandRouterService";

export {CAPITALIST_THREAD_ID, SupervisorLogService} from "../../service/board/message/SupervisorLogService";

export type {BoardOverview} from "../../service/board/view/OverviewService";

export {OverviewService} from "../../service/board/view/OverviewService";

export type {NodeProcSample, ResourceSampleView} from "../../service/board/view/SysmonService";

export {SysmonService} from "../../service/board/view/SysmonService";

export {SourcesService} from "../../service/board/message/SourcesService";

export {SettingsService} from "../../service/board/view/SettingsService";

export type {ServeOptions, Served} from "../../service/board/BoardTypes";


// 默认只监听回环地址；对外网卡开放需显式传 --host。

type ViewCache = Map<string, { at: number; val: unknown }>;


// 视图缓存的对外形态：带泛型的取值函数，外加清空。
interface CachedView {
  <T>(key: string, ttlMs: number, build: () => T): T;

  clear(): void;
}

export class BoardServer {
  private static instance: BoardServer | null = null;

  static of(): BoardServer {
    return (BoardServer.instance ??= new BoardServer());
  }

  /**
   * 视图缓存：构建结果按 key 存 1～4 秒，写动作必须能立刻作废。
   * `/api/threads` 的 TTL 为 4000 ms，命令结束后若不清缓存，前端立即拉取列表仍会读到命令执行前的页面。
   */
  private createCachedView(viewCache: ViewCache): CachedView {
    return Object.assign(
      <T, >(key: string, ttlMs: number, build: () => T): T => {
        const now = Date.now();
        const hit = viewCache.get(key);
        if (hit !== undefined && now - hit.at < ttlMs) return hit.val as T;
        const val = build();
        viewCache.set(key, {at: now, val});
        if (viewCache.size > 64) {
          for (const [k, v] of viewCache) if (now - v.at > 60_000) viewCache.delete(k);
        }
        return val;
      },
      {clear: (): void => viewCache.clear()},
    ) as CachedView;
  }

  // SSE 单一通道：按会话推投影后的增量，事件名 tail（末条正文增长）与 change（结构变化）。
  private openSse(root: string, req: IncomingMessage, res: ServerResponse): void {
    const query = new URL(req.url ?? "/", "http://localhost").searchParams;
    const thread = String(query.get("thread") ?? "");
    const shard = String(query.get("shard") ?? "");
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const send = (event: string, data: unknown): void => {
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
      }
    };
    const stream = ThreadTailService.of().createThreadTailStream(root, thread, shard, send);
    stream.prime();
    const timer = setInterval(() => {
      try {
        stream.tick();
      } catch {
      }
    }, 500);
    // 心跳用注释行发送，不触发客户端逻辑。
    const ping = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
      }
    }, 15_000);
    // 连接关闭时清除所有定时器；req 与 res 的 close 事件均注册监听，stop 保持幂等。
    let stopped = false;
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      clearInterval(ping);
      try {
        res.end();
      } catch {
      }
    };
    req.on("close", stop);
    req.on("error", stop);
    res.on("close", stop);
  }

  /**
   * 装配请求入口：路由表与分发前置在 board/http.ts（一处，顺序固定），本文件只注入依赖——
   * `/stream` 是长连接，写请求清除缓存是 board 模块的写入口。
   */
  private buildHandler(opts: ServeOptions, cachedView: CachedView): (req: IncomingMessage, res: ServerResponse) => void {
    const deps = {
      stream: (ctx: BoardCtx): void => BoardServer.of().openSse(opts.root, ctx.req, ctx.res),
      onWrite: (): void => {
        CacheService.of().invalidateBoardCaches(cachedView);
      },
    };
    const routes = BoardHttp.of().boardRoutes(deps);
    return (req: IncomingMessage, res: ServerResponse): void => {
      const ctx: BoardCtx = {req, res, url: req.url ?? "/", opts, cachedView};
      // 全看板唯一的 catch：路由与 Service 抛出的异常统一进入 fail。
      void BoardHttp.of().handleBoardRequest(ctx, routes, deps)
        .then((handled) => {
          if (handled) return;
          // 路由表未命中：页面与静态资源仍走原本的托管与默认页。
          if (AssetsService.of().serveBoardWeb(req, res, ctx.url)) return;
          const html = AssetsService.of().missingBoardWebPage();
          AssetsService.of().sendAsset(req, res, html, AssetsService.of().etagOf(html), "text/html; charset=utf-8", 0);
        })
        .catch((err) => BoardHttp.of().fail(ctx, err));
    };
  }

  // 单次 listen：绑定成功返回 true，端口被占用时返回 false，并将原因提供给调用方。
  private listenOnce(server: ReturnType<typeof createServer>, port: number, host: string): Promise<{
    bound: boolean;
    err: unknown
  }> {
    return new Promise<{ bound: boolean; err: unknown }>((resolve) => {
      const onError = (err: unknown): void => {
        server.removeListener("listening", onListening);
        resolve({bound: false, err});
      };
      const onListening = (): void => {
        server.removeListener("error", onError);
        resolve({bound: true, err: null});
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
  }

  // 从 base 端口开始逐个尝试绑定；端口被占用时先尝试回收旧看板，回收成功后再尝试同一端口。
  private async bindBoardPort(handler: (req: IncomingMessage, res: ServerResponse) => void, root: string, base: number, tries: number, host: string): Promise<{
    server: ReturnType<typeof createServer>;
    port: number
  }> {
    let lastErr: unknown = null;
    let reclaimed = false;
    for (let i = 0; i < tries; i += 1) {
      const port = base + i;
      const server = createServer(handler);
      const {bound, err} = await BoardServer.of().listenOnce(server, port, host);
      if (bound) return {server, port};
      lastErr = err;
      if (!reclaimed && (await LifecycleService.of().reclaimStaleBoard(root, port))) {
        reclaimed = true;
        i -= 1;
        continue;
      }
      try {
        server.close();
      } catch {
      }
    }
    throw new Error(
      `端口 ${base}~${base + tries - 1} 均被占用，看板未能启动：${
        TextUtils.errText(lastErr)
      }`,
    );
  }

  async serveBoard(opts: ServeOptions): Promise<Served> {
    const host = opts.host ?? "127.0.0.1";
    const tries = opts.maxPortTries ?? 20;
    const base = opts.port ?? 7788;
    BoardAuth.of().configureBoardAuth(BoardAuth.of().loadOrCreateBoardKey(opts.root, opts.newKey === true), opts.secure === true);

    const cachedView = BoardServer.of().createCachedView(new Map<string, { at: number; val: unknown }>());
    const stopOrphanWatch = LifecycleService.of().watchOrphanSupervisors(opts.root, (s) => {
      opts.out?.(s);
    });
    const {
      server,
      port
    } = await BoardServer.of().bindBoardPort(BoardServer.of().buildHandler(opts, cachedView), opts.root, base, tries, host);

    LifecycleService.of().markBoardStarted(opts.root, port);
    // 非安全模式不带 key，地址可直接打开。
    const url = BoardAuth.of().boardSecureOn()
      ? `http://${host}:${port}/?key=${BoardAuth.of().boardKeyOf()}`
      : `http://${host}:${port}/`;
    return {
      server,
      url,
      port,
      close: () => {
        stopOrphanWatch();
        try {
          server.close();
        } catch {
        }
      },
    };
  }

  snapshotJson(root: string): string {
    return `${JSON.stringify(MessageSnapshotService.of().buildSnapshot(root), null, 2)}\n`;
  }
}
