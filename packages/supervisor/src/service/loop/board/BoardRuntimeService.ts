/** 看板运行时：起服务、按构建产物热重载、可被申报唤醒的空闲等待与关闭。启动段与 tick 的 boardReload 阶段共用这一份；
 *  `board_url` 的落盘由调用方写回，本模块只回报「新地址」，避免 `rec` 的写入分散在两个模块。 */

import {existsSync} from "node:fs";
import {join} from "node:path";
import {TextUtils} from "../../../kernel/util/TextUtils";


import {Lang} from "../../../kernel/Lang";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {BoardModuleReloadService} from "../../BoardModuleReloadService";
import type {Served, ServeOptions} from "../../board/BoardTypes";
import {LIMITS as CONFIG_LIMITS} from "../LoopConfigService";
import {BoardStampService} from "./BoardStampService";
import type {SupervisorOptions} from "../Types";


type ServeFn = (opts: ServeOptions) => Promise<Served>;


export interface BoardRuntimeArgs {
  root: string;
  opts: SupervisorOptions;
  out: (s: string) => void;
  detail: (s: string) => void;
}


export interface BoardRuntime {
  // `--no-board` 时为 false，本运行时不参与任何判定。
  readonly enabled: boolean;
  // 当前在服务的看板；未启动或已关闭时为 null。
  readonly serving: Served | null;
  // 当前看板是否在监听；`serving` 为空时为 false。
  readonly listening: boolean;

  // 启动看板；返回新地址，未启动时为 null（调用方据此写 `board_url`）。
  start(): Promise<string | null>;

  // 产物版本稳定且间隔足够时换服务；返回新地址，未换则为 null。
  reloadIfStale(): Promise<string | null>;

  // 可被 `POST /api/mq` 提前结束的等待。
  idle(ms: number): Promise<void>;

  wake(): void;

  close(): void;
}


// 运行时可变的看板状态。用持有对象封装：赋值在闭包内，普通 let 会被流分析视为恒为 null。
type BoardState = {
  serving: Served | null;
  // 当前正在服务的看板实现；重启失败时据此恢复旧版。
  serve: ServeFn | null;
  // 当前正在服务的产物版本（见 boardBuildStamp），用于判定是否需要重启。
  stamp: string | null;
  // 启动那一刻 core 产物的内容指纹；热重载前比对指纹，变化则不能热重载。
  coreHashAtBoot: string | null;
  // 待重启的产物版本与首次观测到的时刻；一次 build 横跨数秒，重启须待版本稳定并留足间隔。
  pendingStamp: string | null;
  pendingSince: number;
  lastReload: number;
};


type BoardCtx = {
  root: string;
  opts: SupervisorOptions;
  out: (s: string) => void;
  detail: (s: string) => void;
  st: BoardState;
  wake: () => void;
};

export class BoardRuntimeService {
  private static instance: BoardRuntimeService | null = null;

  static of(): BoardRuntimeService {
    return (BoardRuntimeService.instance ??= new BoardRuntimeService());
  }

  /**
   * 加载看板产物并预检（清除缓存 → 重新 require → 确认前端产物在位）；
   * 预检在关闭旧服务之前，拦截无法运行的新产物。
   */
  private async loadBoardModule(): Promise<{ ok: true; serve: ServeFn } | { ok: false; message: string }> {
    BoardModuleReloadService.of().clearBoardModuleCache();
    try {
      const {BoardServer} = await import("../../../api/board/BoardServer");
      const serve = BoardServer.of().serveBoard.bind(BoardServer.of());
      // 看板仅提供 Vue 版本：产物缺失时页面无法加载，预检须拦截并给出构建步骤。
      const index = join(__dirname, "..", "..", "..", "board-web", "index.html");
      if (!existsSync(index)) {
        return {ok: false, message: "缺少前端产物 dist/board-web/index.html（先运行 npm run build:web）"};
      }
      return {ok: true, serve};
    } catch (err) {
      return {ok: false, message: TextUtils.errText(err)};
    }
  }

  /*
   * 可被申报唤醒的等待：`POST /api/mq` 调 `wake()` 提前结束本轮空闲。
   * `idle` 仍是“最多等 ms”，推送只决定响应快慢，消息以队列文件为准；推送丢失只放慢响应，消息不丢失。
   */
  private makeIdle(): { idle: (ms: number) => Promise<void>; wake: () => void } {
    let wakeTick: (() => void) | null = null;
    const wake = (): void => {
      wakeTick?.();
    };
    const idle = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          wakeTick = null;
          resolve();
        };
        timer = setTimeout(finish, ms);
        wakeTick = finish;
      });
    return {idle, wake};
  }

  // 启动看板并将地址写入状态：地址既输出到终端，也写入 supervisor.json 供 `capitalist status` 使用。
  private async serveBoardNow(c: BoardCtx, serve: ServeFn, record: boolean): Promise<Served> {
    const served = await serve({
      root: c.root,
      port: CONFIG_LIMITS.defaultBoardPort,
      maxPortTries: CONFIG_LIMITS.boardPortTries,
      secure: c.opts.boardSecure === true,
      onMq: c.wake,
      ...(c.opts.token ? {token: c.opts.token} : {}),
    });
    c.st.serving = served;
    c.st.serve = serve;
    // board_serve 只记录首次启动；重启记录独立的 board_reload（含旧端口、新端口、触发文件数）。
    if (record) LedgerModel.of().recordEvent(c.root, "board_serve", {url: served.url, port: served.port, root: c.root});
    return served;
  }

  private async startBoard(c: BoardCtx): Promise<string | null> {
    const loaded = await BoardRuntimeService.of().loadBoardModule();
    if (!loaded.ok) {
      c.out(Lang.of().t(`[supervisor] host not started: ${loaded.message}`, `[监工] 看板未启动：${loaded.message}`));
      return null;
    }
    try {
      const served = await BoardRuntimeService.of().serveBoardNow(c, loaded.serve, true);
      c.out(Lang.of().t(`[supervisor] host ${served.url}`, `[监工] 看板 ${served.url}`));
      c.st.stamp = BoardStampService.of().boardBuildStamp()?.stamp ?? null;
      // 记录启动时的 core 指纹：热重载不更换 core，core 变化须拦截热重载。
      c.st.coreHashAtBoot = BoardStampService.of().coreContentHash();
      return served.url;
    } catch (err) {
      // 端口占用、监听失败时监工照常运行，仅无看板。
      c.out(Lang.of().t(`[supervisor] host not started: ${TextUtils.errText(err)}`, `[监工] 看板未启动：${TextUtils.errText(err)}`));
      return null;
    }
  }

  /**
   * core 变化时不热重载：新 board 会调用旧 core 不存在的函数导致接口 500。
   * 旧版 board 配旧版 core 自洽，继续服务；监工重启后加载全套新版本。
   * @returns true 表示已拦下本次热重载。
   */
  private blockedByCoreChange(c: BoardCtx, files: number): boolean {
    const nowCore = BoardStampService.of().coreContentHash();
    if (!nowCore || !c.st.coreHashAtBoot || nowCore === c.st.coreHashAtBoot) return false;
    c.detail(
      Lang.of().t(
        "[supervisor] board not hot-reloaded: this build changed core; hot reload would pair the new board with the old core (API would 500). " +
        "The board keeps the version from startup; restart the supervisor to load the new one.",
        "[监工] 看板未热重载：本次构建改动了 core，热重载会得到“新版 board + 旧版 core”（接口会 500）。" +
        "看板继续使用启动时加载的版本；重启监工后加载新版本。",
      ),
    );
    // core 变化判断每轮调度都会命中，按 key 节流以免占满异常窗口；累计次数计入 `repeat`。
    LedgerModel.of().recordEventThrottled(
      c.root,
      "board_reload_blocked",
      {files, reason: "core 产物已变化，热重载无法保证模块同批"},
      {key: "core-changed", windowMs: 10 * 60_000},
    );
    return true;
  }

  // 用已加载的实现换服务；新产物无法启动时按原端口恢复旧版。
  private async serveNewBuild(c: BoardCtx, serve: ServeFn, stamp: string, files: number): Promise<string | null> {
    const oldPort = c.st.serving?.port ?? CONFIG_LIMITS.defaultBoardPort;
    try {
      c.st.serving?.close();
      c.st.serving = null;
      const served = await BoardRuntimeService.of().serveBoardNow(c, serve, false);
      c.st.stamp = stamp;
      c.detail(Lang.of().t(`[supervisor] board restarted on the new build (port ${served.port})`, `[监工] 看板已按新构建重启（端口 ${served.port}）`));
      LedgerModel.of().recordEvent(c.root, "board_reload", {from_port: oldPort, port: served.port, files});
      return served.url;
    } catch (err) {
      const message = TextUtils.errText(err);
      c.st.stamp = stamp;
      // 新产物无法启动：按原端口恢复旧版。旧实现仍在 st.serve 中，清除缓存只影响下次 require。
      if (c.st.serve) {
        try {
          const served = await BoardRuntimeService.of().serveBoardNow(c, c.st.serve, false);
          c.detail(
            Lang.of().t(
              `[supervisor] board not restarted on the new build; keeping the old version (port ${c.st.serving?.port ?? oldPort}): ${message}`,
              `[监工] 看板未按新构建重启，继续用旧版（端口 ${c.st.serving?.port ?? oldPort}）：${message}`,
            ),
          );
          return served.url;
        } catch {
          // 旧版恢复同样失败：放弃恢复，转入下方的统一失败提示。
        }
      }
      c.out(Lang.of().t(`[supervisor] host not started: ${message}`, `[监工] 看板未启动：${message}`));
      return null;
    }
  }

  // 产物变化后更换服务；失败只降级，不影响看板可用。
  private async reloadBoard(c: BoardCtx, next: { stamp: string; files: number }): Promise<string | null> {
    if (BoardRuntimeService.of().blockedByCoreChange(c, next.files)) {
      c.st.stamp = next.stamp;
      return null;
    }
    const loaded = await BoardRuntimeService.of().loadBoardModule();
    if (!loaded.ok) {
      // 新产物加载失败：旧 server 未改动，继续服务；同名构建不重复刷新。
      c.st.stamp = next.stamp;
      c.detail(
        Lang.of().t(
          `[supervisor] board not restarted on the new build; keeping the old version: ${loaded.message}`,
          `[监工] 看板未按新构建重启，继续用旧版：${loaded.message}`,
        ),
      );
      return null;
    }
    return BoardRuntimeService.of().serveNewBuild(c, loaded.serve, next.stamp, next.files);
  }

  // 看板随构建重启：产物版本变化后待稳定并留足间隔再换服务；看板未启动时不参与判定。
  private async reloadIfStale(c: BoardCtx, quietMs: number, minGapMs: number): Promise<string | null> {
    if (!c.st.serving) return null;
    const cur = BoardStampService.of().boardBuildStamp();
    if (!cur || cur.stamp === c.st.stamp) return null;
    if (c.st.pendingStamp !== cur.stamp) {
      // 新版本首次出现时先记录，等稳定后再重启。
      c.st.pendingStamp = cur.stamp;
      c.st.pendingSince = Date.now();
      return null;
    }
    if (Date.now() - c.st.pendingSince < quietMs || Date.now() - c.st.lastReload < minGapMs) return null;
    c.st.pendingStamp = null;
    c.st.lastReload = Date.now();
    return BoardRuntimeService.of().reloadBoard(c, cur);
  }

  createBoardRuntime(args: BoardRuntimeArgs): BoardRuntime {
    const {root, opts, out, detail} = args;
    const enabled = opts.board !== false;
    // 合并参数可配；自动化验证将合并参数压到毫秒级，以便在一次测试内触发多次构建。
    const reloadQuietMs = BoardStampService.of().positiveMs(
      opts.boardQuietMs,
      process.env.CAPITALIST_BOARD_RELOAD_QUIET_MS,
      CONFIG_LIMITS.defaultBoardReloadQuietMs,
    );
    const reloadMinGapMs = BoardStampService.of().positiveMs(
      opts.boardMinGapMs,
      process.env.CAPITALIST_BOARD_RELOAD_MIN_GAP_MS,
      CONFIG_LIMITS.defaultBoardReloadMinGapMs,
    );
    const st: BoardState = {
      serving: null,
      serve: null,
      stamp: null,
      coreHashAtBoot: null,
      pendingStamp: null,
      pendingSince: 0,
      lastReload: 0,
    };
    const {idle, wake} = BoardRuntimeService.of().makeIdle();
    const ctx: BoardCtx = {root, opts, out, detail, st, wake};

    return {
      get enabled() {
        return enabled;
      },
      get serving() {
        return st.serving;
      },
      get listening() {
        return st.serving?.server.listening === true;
      },
      start: () => (enabled ? BoardRuntimeService.of().startBoard(ctx) : Promise.resolve(null)),
      reloadIfStale: () => (enabled ? BoardRuntimeService.of().reloadIfStale(ctx, reloadQuietMs, reloadMinGapMs) : Promise.resolve(null)),
      idle,
      wake,
      close: () => {
        st.serving?.close();
        st.serving = null;
      },
    };
  }
}
