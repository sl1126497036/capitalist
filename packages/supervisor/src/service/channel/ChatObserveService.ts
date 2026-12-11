export class ChatObserveService {
  private static instance: ChatObserveService | null = null;

  static of(): ChatObserveService {
    return (ChatObserveService.instance ??= new ChatObserveService());
  }

  /**
   * 从 stream-json 协议行里取上下文数值与模型名。
   *
   * 规则与 `ModelUsageRules` 一致：assistant 行的 usage 是本次请求占用，result 行的 usage 是会话累计值。
   */

  /**
   * 从 stream-json 的 `result` 行取上下文数值，规则与 usage.ts 一致。
   * `_meta` 中以 `/contextUsed` 结尾的键为已用，`modelUsage[模型].contextWindow` 为窗口；按后缀匹配以兼容厂商前缀。
   */
  contextUsageOfResult(o: unknown): { used: number | null; window: number | null } {
    if (!o || typeof o !== "object") return {used: null, window: null};
    const rec = o as Record<string, unknown>;
    let used: number | null = null;
    let window: number | null = null;
    const meta = rec._meta;
    if (meta && typeof meta === "object") {
      for (const [k, v] of Object.entries(meta as Record<string, unknown>)) {
        if (k.endsWith("/contextUsed")) {
          const n = Number(v);
          if (Number.isFinite(n) && n > 0) used = n;
          break;
        }
      }
    }
    const mu = rec.modelUsage;
    if (mu && typeof mu === "object") {
      const first = Object.values(mu as Record<string, unknown>)[0];
      if (first && typeof first === "object") {
        const w = Number((first as Record<string, unknown>).contextWindow);
        if (Number.isFinite(w) && w > 0) window = w;
      }
    }
    return {used, window};
  }

  /** result 行 `modelUsage` 的模型名，取第一个键，与 {@link contextUsageOfResult} 规则一致；窗口属模型属性，换模型后失效。 */
  contextModelOfResult(o: unknown): string {
    if (!o || typeof o !== "object") return "";
    const mu = (o as Record<string, unknown>).modelUsage;
    if (!mu || typeof mu !== "object") return "";
    const key = Object.keys(mu as Record<string, unknown>)[0];
    return String(key ?? "").trim();
  }

  /**
   * 从 stream-json 的 `assistant` 行取本次请求的上下文占用。`result.usage` 为会话累计值，不能当占用；
   * `message.usage.input_tokens` 只记本次请求且含缓存命中。`_meta.contextUsed` 仅在 ACP 通道上报，headless 模式取末条有数值的 assistant 行；result 行在其后解析，有实际数值时覆盖。
   */
  contextUsedOfAssistantMessage(o: unknown): number | null {
    if (!o || typeof o !== "object") return null;
    const msg = (o as Record<string, unknown>).message;
    if (!msg || typeof msg !== "object") return null;
    const usage = (msg as Record<string, unknown>).usage;
    if (!usage || typeof usage !== "object") return null;
    const n = Number((usage as Record<string, unknown>).input_tokens);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  // 从 assistant 行取 `message.model`；宿主未给时返回空串。
  assistantModelOf(o: unknown): string {
    const msg = (o as Record<string, unknown>)?.message;
    if (!msg || typeof msg !== "object") return "";
    return String((msg as Record<string, unknown>).model ?? "").trim();
  }
}
