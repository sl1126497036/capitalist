/**
 * 退出清理表。看板端口与工作进程随监工一并释放；登记与执行分离，创建成功后登记幂等清理函数。
 * SIGINT、SIGTERM、`capitalist supervise-stop` 与 `beforeExit` 共用 {@link disposeAll}。
 * 清理按登记逆序执行且只执行一次，避免重复关闭引发异常。
 */

// 清理函数须同步且不抛出异常；异常只记录，不中断后续清理。
export type Disposer = () => void;


interface Entry {
  name: string;
  fn: Disposer;
}


// 本模块的可变状态。模块外不可见。
const state = {
  disposed: false,
  // 登记顺序即清理的逆序。
  entries: [] as Entry[],
};

export class DisposeService {
  private static instance: DisposeService | null = null;

  static of(): DisposeService {
    return (DisposeService.instance ??= new DisposeService());
  }

  // 资源创建成功后登记；创建失败不登记。
  registerDisposer(name: string, fn: Disposer): void {
    state.entries.push({name, fn});
  }

  /**
   * 执行全部清理。
   *
   * @param reason 触发原因，仅用于报错文案（`shutdown` / `beforeExit` 等）。
   * @returns 失败项的描述，空数组表示全部成功。第二次调用恒返回空数组。
   */
  disposeAll(reason: string): string[] {
    if (state.disposed) return [];
    state.disposed = true;

    const failures: string[] = [];
    for (let i = state.entries.length - 1; i >= 0; i -= 1) {
      const e = state.entries[i];
      if (!e) continue;
      try {
        e.fn();
      } catch (err) {
        failures.push(`${e.name}: ${String((err as Error)?.message ?? err)}（${reason}）`);
      }
    }
    state.entries.length = 0;
    return failures;
  }

  // 测试用：清空登记并复位“已清理”标记。
  __resetDisposers(): void {
    state.entries.length = 0;
    state.disposed = false;
  }
}
