/** 看板访问控制：安全模式下的访问 key、同源判定与数据接口的客户端标识。
 *  key 与开关只在本模块持有，启动时经 `configureBoardAuth` 写入一次；其余模块仅通过 `boardKeyOf` / `boardSecureOn` 读取。 */

import {randomBytes, timingSafeEqual} from "node:crypto";
import {IncomingMessage} from "node:http";
import {BoardKeyModel} from "../../model/record/BoardKeyModel";
import type {BoardCtx} from "../../service/board/BoardTypes";
import {TextUtils} from "../../kernel/util/TextUtils";


// 本模块的可变状态。模块外不可见。
const state = {
  boardKey: "",
  /**
   * 是否校验访问 key（安全模式）。
   *
   * 默认关闭。看板仅监听回环地址，默认无需 key。需要区分本机其他用户，或以 `capitalist board --host`
   * 对外开放时，启动时传入 `--secure`。关闭后不比对 key，同源判定与客户端标识头仍生效。
   */
  boardSecure: false,
};


export const BOARD_KEY_COOKIE = "supervisor_board_key";

export class BoardAuth {
  private static instance: BoardAuth | null = null;

  static of(): BoardAuth {
    return (BoardAuth.instance ??= new BoardAuth());
  }

  // 复用已落盘的 key；缺失或过短（旧文件被截断）时生成新 key 并落盘。
  loadOrCreateBoardKey(root: string, forceNew: boolean): string {
    if (!forceNew) {
      const old = BoardKeyModel.of().readBoardKey(root);
      if (old.length >= 16) return old;
    }
    const key = randomBytes(18).toString("base64url");
    BoardKeyModel.of().writeBoardKey(root, key);
    return key;
  }

  // 采用常数时间比较；长度不同时直接判定为不相等。
  keyEquals(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    if (x.length !== y.length) return false;
    return timingSafeEqual(x, y);
  }

  needKeyPage(): string {
    return [
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      "<title>capitalist - 需要访问 key</title>",
      "<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;",
      "background:#0b1020;color:#c8d3e6;font:14px/1.7 system-ui,-apple-system,'Segoe UI',sans-serif}",
      ".box{max-width:560px;padding:32px 36px;border:1px solid #24304a;border-radius:12px;background:#111830}",
      "h1{margin:0 0 12px;font-size:16px;font-weight:600;color:#e6edf8}",
      "p{margin:8px 0;color:#8fa1bd}code{font-family:ui-monospace,Menlo,Consolas,monospace;",
      "background:#1a2338;padding:2px 6px;border-radius:4px;color:#9ecbff}</style></head><body>",
      '<div class="box"><h1>需要访问 key</h1>',
      "<p>安全模式要求访问 key。访问 key 每次启动时生成，参见启动日志。</p>",
      "<p>使用带 key 的地址访问一次后，浏览器会将 key 保存为会话 cookie，关闭浏览器即失效：</p>",
      "<p><code>http://&lt;主机&gt;:&lt;端口&gt;/?key=&lt;访问 key&gt;</code></p>",
      "<p>访问 key 也可从启动监工时终端输出的 <code>board_url</code> 获取，或执行 <code>capitalist status</code> 查看。</p>",
      "</div></body></html>",
    ].join("");
  }

  sameOrigin(req: IncomingMessage): boolean {
    const origin = String(req.headers.origin ?? "").trim();
    if (!origin) return true;
    const host = String(req.headers.host ?? "").trim();
    if (!host) return false;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }

  isImageGet(req: IncomingMessage, url: string): boolean {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    return url === "/api/attachment" || url.startsWith("/api/attachment?");
  }

  hasClientHeader(req: IncomingMessage, url: string): boolean {
    if (url.startsWith("/stream")) return true;
    return String(req.headers["x-capitalist-client"] ?? "").trim() === "board";
  }

  /**
   * 请求是否来自本机回环地址。
   *
   * 指令、记忆、上传等接口只对本机开放；判定集中处理，避免各路由各写一份字面量比较，
   * 漏改一处就等于放宽一个接口的边界。
   */
  isLoopback(ctx: BoardCtx): boolean {
    const peer = ctx.req.socket.remoteAddress ?? "";
    return peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  }

  /**
   * 数据接口：缺少 key 时返回 JSON，而不是引导页。
   *
   * `/health` 与 `/stream` 按数据接口处理是现状语义：前者向探活方返回 JSON，后者服务 SSE 客户端，
   * 收到 HTML 引导页均会解析失败。
   */
  isDataPath(path: string): boolean {
    return path.startsWith("/api/") || path === "/health" || path === "/stream";
  }

  /**
   * 鉴权第 2 步：安全模式访问 key。返回 `true` 表示放行。
   *
   * 返回 `false` 表示已就地写完响应（302 跳转或 401，属浏览器导航流程，不进入四类信封）。
   * 非安全模式直接放行；cookie 与 `?key=` 同等有效。
   */
  checkBoardKey(ctx: BoardCtx): boolean {
    if (!state.boardSecure) return true;
    const {req, res, url} = ctx;
    const cookie = String(req.headers.cookie ?? "");
    const hasCookie = cookie.split(";").some((c) => c.trim() === `${BOARD_KEY_COOKIE}=${state.boardKey}`);

    if (hasCookie) return true;

    const q = url.indexOf("?");
    const qs = q >= 0 ? new URLSearchParams(url.slice(q + 1)) : null;
    const given = String(qs?.get("key") ?? "").trim();
    if (given && BoardAuth.of().keyEquals(given, state.boardKey)) {
      // 写入 cookie 后从地址栏清除 key。
      const u = new URL(url, "http://placeholder");
      u.searchParams.delete("key");
      const loc = `${u.pathname}${u.search}` || "/";
      res.writeHead(302, {
        location: loc,
        // 会话 cookie：不设 Max-Age，关闭浏览器即失效。
        "set-cookie": `${BOARD_KEY_COOKIE}=${state.boardKey}; Path=/; HttpOnly; SameSite=Lax`,
        "cache-control": "no-store",
      });
      res.end();
      return false;
    }

    if (BoardAuth.of().isDataPath(TextUtils.pathname(url))) {
      res.writeHead(401, {"content-type": "application/json; charset=utf-8", "cache-control": "no-store"});
      res.end(JSON.stringify({error: "需要访问 key：请使用启动时打印的带 ?key= 参数的地址访问看板"}));
    } else {
      res.writeHead(401, {"content-type": "text/html; charset=utf-8", "cache-control": "no-store"});
      res.end(BoardAuth.of().needKeyPage());
    }
    return false;
  }

  // 写入本次启动的访问 key 与安全模式开关。看板启动时调用一次。
  configureBoardAuth(key: string, secure: boolean): void {
    state.boardKey = key;
    state.boardSecure = secure;
  }

  // 启动日志拼接访问地址时需要当前 key。
  boardKeyOf(): string {
    return state.boardKey;
  }

  // 日志根据安全模式开关决定是否打印带 key 的地址。
  boardSecureOn(): boolean {
    return state.boardSecure;
  }
}
