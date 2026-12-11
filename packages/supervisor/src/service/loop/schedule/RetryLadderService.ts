/**
 * 重试阶梯：按尝试次数给出退避时长与抖动比例，取值来自环境变量。
 */


// 本文件的阈值。调参只改这里。
export const LIMITS = Object.freeze({
  defaultRetryBaseMs: 60_000,
  defaultRetryFactor: 2,
  defaultRetryMaxMs: 240_000,
  defaultRetryJitter: 0.2,
});

export class RetryLadderService {
  private static instance: RetryLadderService | null = null;

  static of(): RetryLadderService {
    return (RetryLadderService.instance ??= new RetryLadderService());
  }

  retryDelaysMs(): readonly number[] {
    const raw = process.env.CAPITALIST_RETRY_DELAYS_MS;
    if (raw) {
      const parsed = raw
        .split(",")
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isFinite(n) && n >= 0);
      if (parsed.length > 0) return parsed;
    }
    const base = RetryLadderService.of().envNumber("CAPITALIST_RETRY_BASE_MS", LIMITS.defaultRetryBaseMs);
    const rawFactor = RetryLadderService.of().envNumber("CAPITALIST_RETRY_FACTOR", LIMITS.defaultRetryFactor);
    const factor = rawFactor > 1 ? rawFactor : LIMITS.defaultRetryFactor;
    const ceiling = Math.max(base, RetryLadderService.of().envNumber("CAPITALIST_RETRY_MAX_MS", LIMITS.defaultRetryMaxMs));
    const ladder: number[] = [];
    // 上限封顶后阶梯长度有限；32 级只是防止 factor 极接近 1 时无法收敛。
    for (let i = 0; i < 32; i += 1) {
      const v = Math.round(base * factor ** i);
      if (!Number.isFinite(v) || v <= 0) break;
      if (v >= ceiling) {
        ladder.push(ceiling);
        return ladder;
      }
      ladder.push(v);
    }
    if (ladder.length === 0) ladder.push(ceiling);
    return ladder;
  }

  // 读一个非负毫秒/倍数配置；缺失或非法时回落到默认值。
  envNumber(key: string, fallback: number): number {
    const raw = process.env[key];
    if (!raw) return fallback;
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  }

  /**
   * 抖动比例：`CAPITALIST_RETRY_JITTER`（0~1，默认 0.2）。抖动比例将同时到期的重派在本地错峰，
   * 不改变阶梯的单调递增与上限。
   */
  retryJitterRatio(): number {
    const n = RetryLadderService.of().envNumber("CAPITALIST_RETRY_JITTER", LIMITS.defaultRetryJitter);
    return n > 1 ? 1 : n;
  }
}
