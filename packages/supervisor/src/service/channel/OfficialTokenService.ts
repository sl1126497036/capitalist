/** 子进程使用的访问令牌：`CAPITALIST_TOKEN_INJECT=1`（意图）且注入组件存在（能力）才启用，缺一个均不启用；
 *  令牌为空时改用宿主 CLI 自身登录态。注入实现不入库、不参与编译，运行时按产物是否存在决定加载。
 *  令牌只留在进程内存与子进程环境：不写日志、不复制、不写入磁盘，也不提供导出途径。 */

import {existsSync} from "node:fs";
import {createRequire} from "node:module";
import {join} from "node:path";


// 本文件的阈值。调参只改这里。
const LIMITS = Object.freeze({
  // 缓存时长。被动解析只读环境，缓存只用来避免重复解析。
  ttlMs: 30_000,
});


// 本模块的可变状态。模块外不可见。
const state = {
  cache: null as { at: number; token: string; source: TokenSource } | null,
  // 启动时读取的失败原因，供诊断输出。被动解析不覆盖启动失败原因。
  lastFailure: "" as TokenFailure,
  // 已加载的组件实例；`undefined` 表示尚未查询，`null` 表示不存在。
  injector: undefined as TokenInjector | null | undefined,
};


// 令牌来源。`host` 为宿主登录态，`env` 为启动时已取得的令牌。
export type TokenSource = "env" | "host" | "none";


// 读取失败原因。`denied` 需用户重新执行并允许，`missing` 需先登录。
export type TokenFailure = "denied" | "missing" | "encrypted" | "empty" | "";


// 注入组件的结构。实现由外部提供，主流程按结构取用。
export interface TokenInjector {
  read(): { token: string; expiresAt: number; domain: string; failure: TokenFailure };

  diag(): Record<string, unknown>;
}


const req = createRequire(__filename);

export class OfficialTokenService {
  private static instance: OfficialTokenService | null = null;

  static of(): OfficialTokenService {
    return (OfficialTokenService.instance ??= new OfficialTokenService());
  }

  /**
   * 是否下发令牌。
   *
   * 默认关闭。宿主对自身登录态设有访问询问，读取会打断启动；需要沿用启动时读到的
   * 令牌时，置 `CAPITALIST_TOKEN_INJECT=1`。
   */
  tokenInjectionEnabled(): boolean {
    return String(process.env.CAPITALIST_TOKEN_INJECT ?? "").trim() === "1";
  }

  /**
   * 加载注入组件。
   *
   * 判据是编译产物是否存在：产物缺失时返回 `null`，此后一律不注入，调用方无需改动。
   */
  loadInjector(): TokenInjector | null {
    if (state.injector !== undefined) return state.injector;
    state.injector = null;
    const entry = join(__dirname, "..", "..", "token-inject", "index.js");
    if (!existsSync(entry)) return state.injector;
    try {
      const mod = req(entry) as { createInjector?: () => TokenInjector };
      if (typeof mod?.createInjector === "function") state.injector = mod.createInjector();
    } catch {
      state.injector = null;
    }
    return state.injector;
  }

  // 注入组件是否可用。供诊断命令与启动提示使用。
  tokenInjectorPresent(): boolean {
    return OfficialTokenService.of().loadInjector() !== null;
  }

  /**
   * 取宿主登录态。
   *
   * 只在启动命令里调用：读取会触发宿主的一次访问询问，必须发生在用户可见的调用路径上。
   * 注入组件不可用时按缺失处理，不改用其他读取方式。
   */
  readHostCredential(): {
    token: string;
    expiresAt: number;
    domain: string;
    failure: TokenFailure;
  } {
    const inj = OfficialTokenService.of().loadInjector();
    if (!inj) {
      state.lastFailure = "missing";
      return {token: "", expiresAt: 0, domain: "", failure: "missing"};
    }
    const r = inj.read();
    state.lastFailure = r.failure;
    return r;
  }

  // 读取诊断。开关关闭只报关闭；开启时才检查组件，不触碰读取路径。
  hostTokenDiag(): Record<string, unknown> {
    if (!OfficialTokenService.of().tokenInjectionEnabled()) return {injection: "off"};
    const inj = OfficialTokenService.of().loadInjector();
    if (!inj) return {injection: "absent", reason: "注入组件不存在"};
    return {injection: "on", ...inj.diag()};
  }

  /**
   * 被动解析：只取已经在环境里的令牌。
   *
   * 本模块不读任何文件。令牌只有一个来源：启动命令读到后写入环境，
   * 由整棵进程树继承。
   */
  private resolvePassive(): { token: string; source: TokenSource } {
    const fromEnv = String(process.env.CAPITALIST_HOST_TOKEN ?? "").trim();
    if (fromEnv) return {token: fromEnv, source: "env"};

    return {token: "", source: "none"};
  }

  private refresh(): { token: string; source: TokenSource } {
    const now = Date.now();
    if (state.cache && now - state.cache.at < LIMITS.ttlMs) return state.cache;
    state.cache = {at: now, ...OfficialTokenService.of().resolvePassive()};
    return state.cache;
  }

  // 当前可用的令牌；取不到返回空串。
  officialAccessToken(): string {
    return OfficialTokenService.of().refresh().token;
  }

  // 令牌来源：`env` 启动时取到，`host` 宿主登录态，`none` 不可用。
  officialTokenSource(): TokenSource {
    return OfficialTokenService.of().refresh().source;
  }

  // 启动时读取的失败原因，供启动日志给出对应的下一步。
  officialTokenFailure(): TokenFailure {
    return state.lastFailure;
  }

  /**
   * 启动命令调用：在开关打开且组件存在时读一次宿主登录态。
   *
   * 读到的令牌写入本进程环境，由监工及其拉起的所有进程继承；此后对话、派单、工作进程
   * 均只读环境，不再询问第二次。读不到时不反复重试，由调用方输出一次明确提示。
   *
   * @returns 取到时的来源；未取到返回 `none`。
   */
  warmHostToken(): TokenSource {
    const fromEnv = String(process.env.CAPITALIST_HOST_TOKEN ?? "").trim();
    if (fromEnv) {
      state.cache = null;
      return "env";
    }

    if (!OfficialTokenService.of().tokenInjectionEnabled()) {
      state.lastFailure = "";
      return "none";
    }

    const host = OfficialTokenService.of().readHostCredential();
    if (host.token) {
      process.env.CAPITALIST_HOST_TOKEN = host.token;
      state.cache = null;
      return "host";
    }
    return "none";
  }

  // 测试用：清空缓存，避免上一条用例的结果影响下一条。
  resetOfficialTokenCacheForTest(): void {
    state.cache = null;
    state.injector = undefined;
  }
}
