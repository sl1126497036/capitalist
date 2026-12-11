// 阻塞等待：锁重试、轮询判活用，不引入异步调用链。

export class SleepUtils {
  private static instance: SleepUtils | null = null;

  static of(): SleepUtils {
    return (SleepUtils.instance ??= new SleepUtils());
  }

  // 同步睡眠指定毫秒。`Atomics.wait` 是不依赖定时器的阻塞原语；`ms <= 0` 直接返回
  // （负值会抛 RangeError），环境不支持时放弃等待，由调用方按超时处理。
  sleepSync(ms: number): void {
    if (ms <= 0) return;
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
      // 环境不支持阻塞等待：限速与重试退化为立即继续
    }
  }
}
