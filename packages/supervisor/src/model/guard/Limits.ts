// 跨模块共用的上限值与上下文窗口换算；窗口写入的编排在 service/context/windowConfig.ts。
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {config as configLoc} from "../record/PathLayoutModel";


// 本文件的阈值。调参只改这里。
export const LIMITS = Object.freeze({
  // 一条待裁决问题（ask）最长可阻断调度的时间。
  askBlockMs: 15 * 60 * 1000,
  // 一条插话/指令生效超过多久后不再拦截“报完成”。
  directiveStaleMs: 30 * 60 * 1000,
  directiveOutcomeGuardMs: 45 * 60 * 1000,
  // 一次插话最多多少字。
  maxSayChars: 8000,
  // 派单处于“已上报、等待监工裁决”期间，最多继续占用并发槽位的时长。
  verdictHoldMs: 10 * 60 * 1000,
  // 监工对话上下文的配置上限（token），默认 600k；面板显式设置的值优先。
  defaultSupervisorContextLimit: 600_000,
  // 未设置时的默认上下文窗口：监工与各工作进程各自独立取值，默认值相同。
  defaultCtxWindow: 600_000,
  // 轻量换代线占生效窗口的比例：监工对话 turn_cap 与调度层 brain_cap 共用，余下两成留给模型输出。
  turnCapRatio: 0.8,
});


// 模型 -> 上下文窗口默认表（token）。
export const MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  "deepseek-v4.1-flash": 1_000_000,
};


/**
 * 宿主对未收录模型回落的占位窗口。
 *
 * 300000 不是任何模型的真实窗口，是宿主的默认值，遇到时按“未上报”处理。采用清单而非
 * 单个常量。新增宿主时按宿主回落值增加一项。
 */
export const HOST_PLACEHOLDER_CONTEXT_WINDOWS: readonly number[] = [300_000];


export const CTX_WINDOW_PRESETS = [300_000, 600_000, 1_000_000] as const;


/**
 * 上下文窗口的作用域。
 *
 * - `default`：未单独设置的监工与任务均取这个值；
 * - `supervisor`：监工自己的值；
 * - 其余字符串：任务会话基名（`capitalist-<任务号>`），同一任务的重派、换代与新工作进程共用。
 *
 * 工作进程 id 是易失标识，由编排层归一到任务基名后再读写；历史版本可能残留以进程 id
 * 或旧分片键存储的 `threads` 字段，读取时不做迁移，也不影响新键。
 * 各作用域取值互不影响：修改监工窗口不会改变任何任务窗口，反之亦然。
 */
export type CtxScope = "default" | "supervisor" | (string & {});


// ctx-window.json 的落盘结构（具体路径由 PathLayoutModel.ctxWindow 决定）。
export interface CtxWindowConfig {
  default: number | null;
  supervisor: number | null;
  // 键为任务会话基名，字段名沿用历史的 threads。
  threads: Record<string, number>;
}

export class Limits {
  private static instance: Limits | null = null;

  static of(): Limits {
    return (Limits.instance ??= new Limits());
  }

  // 模型 id 的查表规则：去空白、转小写。表键遵循同一规则。
  modelKey(model: string): string {
    return String(model ?? "").trim().toLowerCase();
  }

  // 默认表里登记的窗口；无登记返回 0。
  defaultContextWindow(model: string): number {
    const n = MODEL_CONTEXT_WINDOWS[Limits.of().modelKey(model)];
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
  }

  isCtxWindowPreset(n: number): boolean {
    return (CTX_WINDOW_PRESETS as readonly number[]).includes(Math.round(n));
  }

  // 读窗口配置：只保留合法预设，旧格式的 `window` 视为监工值。
  readCtxWindowConfig(root: string): CtxWindowConfig {
    const empty: CtxWindowConfig = {default: null, supervisor: null, threads: {}};
    try {
      // 一轮构建里每行数值会各查一次，这里使用 readJson 的进程内缓存。
      const d = JsonFileUtils.of().readJson<{
        window?: number;
        default?: number;
        supervisor?: number;
        threads?: Record<string, number>
      }>(
        configLoc.ctxWindow(root),
        {},
      );
      const pick = (v: unknown): number | null => {
        const n = Math.round(Number(v));
        return Limits.of().isCtxWindowPreset(n) ? n : null;
      };
      const threads: Record<string, number> = {};
      if (d.threads && typeof d.threads === "object") {
        for (const [k, v] of Object.entries(d.threads)) {
          const n = pick(v);
          if (k && n !== null) threads[k] = n;
        }
      }
      // 旧格式只有一个 window 字段，由监工面板写入：仅视为监工的值，不作为全局限额。
      return {default: pick(d.default), supervisor: pick(d.supervisor) ?? pick(d.window), threads};
    } catch {
      return empty;
    }
  }

  // 整份写窗口配置。合并哪个预设、拒绝哪些值由 Service 决定，这里只落盘。
  writeCtxWindowConfig(root: string, c: CtxWindowConfig): boolean {
    try {
      JsonFileUtils.of().writeJson(configLoc.ctxWindow(root), c);
      return true;
    } catch {
      return false;
    }
  }

  // 该作用域显式设置过的值；未设置时返回 null（不返回默认值，用于区分“未设置”）。
  readCtxWindowChosen(root: string, scope: CtxScope = "default"): number | null {
    const c = Limits.of().readCtxWindowConfig(root);
    if (scope === "supervisor") return c.supervisor;
    if (scope !== "default") return c.threads[scope] ?? null;
    return c.default;
  }

  // 该作用域生效的配置窗口：已设置则采用自身值，否则退回默认预设。
  readCtxWindow(root: string, scope: CtxScope = "default"): number {
    return Limits.of().readCtxWindowChosen(root, scope) ?? Limits.of().readCtxWindowChosen(root, "default") ?? LIMITS.defaultCtxWindow;
  }

  /**
   * 模型真实窗口：宿主数值优先，无数值时查询默认表。
   *
   * 宿主上报的是本次会话真正生效的额度，比表更可信；表只用于填补“宿主未上报”的情况。
   * 宿主对未收录模型常返回一个占位值，这些值按“未知”处理，不参与判断。
   */
  modelRealWindow(model: string, reported?: number | null): number | null {
    const host = Number(reported);
    const hasHost = Number.isFinite(host) && host > 0 && !HOST_PLACEHOLDER_CONTEXT_WINDOWS.includes(Math.round(host));
    if (hasHost) return Math.round(host);
    return Limits.of().defaultContextWindow(model) || null;
  }

  // 默认窗口为 600k；模型真实窗口不足时取真实窗口。
  defaultCtxWindowFor(model: string, reported?: number | null): number {
    const real = Limits.of().modelRealWindow(model, reported);
    return real !== null && real < LIMITS.defaultCtxWindow ? real : LIMITS.defaultCtxWindow;
  }

  /**
   * 生效上下文窗口：该作用域已设置的值优先，未设置时使用模型默认值；两种情况均不超过模型真实窗口。
   */
  effectiveCtxWindow(model: string, reported: number | null | undefined, chosen: number | null): number {
    const real = Limits.of().modelRealWindow(model, reported);
    const want = chosen ?? Limits.of().defaultCtxWindowFor(model, reported);
    return real !== null ? Math.min(want, real) : want;
  }

  /**
   * 判断模型是否支持用户所选的窗口大小。
   *
   * 判据：模型在默认表中登记过则按表判断；未登记则看宿主上报的数值，占位值 300000 视为未知并按不支持处理。
   * @returns 是否支持，以及模型真实窗口。
   */
  ctxWindowSupported(
    model: string,
    reported: number | null | undefined,
    want: number,
  ): { supported: boolean; real: number | null } {
    const real = Limits.of().modelRealWindow(model, reported);
    if (real === null) return {supported: want <= 300_000, real: null};
    return {supported: want <= real, real};
  }

  /**
   * 生效上下文窗口（token）：宿主上报 + 默认表，唯一的换算入口。
   *
   * 规则：宿主未上报或上报占位值时用默认表；上报其他值时以该值为准；两者均无时返回 null，
   * 界面只显示已用量，不虚构上限。看板数值、会话更换判定与监工上下文的超限判定统一调用本函数，
   * 避免界面显示与判定结果不一致。
   */
  resolveContextWindow(model: string, reported?: number | string | null): number | null {
    const host = Number(reported);
    const hasHost = Number.isFinite(host) && host > 0;
    const fallback = Limits.of().defaultContextWindow(model);
    if (!hasHost) return fallback > 0 ? fallback : null;
    const value = Math.round(host);
    if (HOST_PLACEHOLDER_CONTEXT_WINDOWS.includes(value)) {
      return fallback > 0 ? Math.max(fallback, value) : value;
    }
    return value;
  }
}
