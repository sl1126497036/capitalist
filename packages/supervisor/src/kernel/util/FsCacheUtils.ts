/**
 * 进程内 stat 缓存：看板一次请求里同一文件常由多个模块各查一遍，而同步 stat 在文件调用经代理转发时
 * 要走 IPC、Windows 上还要经过杀毒软件扫描，重复几次就耗费数百毫秒。只缓存存在性/大小/修改时间，
 * 内容一律现读；写路径调 {@link invalidatePath} 立即失效。
 */

import {statSync, type Stats} from "node:fs";
// 本文件的阈值。调参只改这里。
const LIMITS = Object.freeze({
  /**
   * 默认有效期。
   *
   * 取值要覆盖“一次页面构建”的耗时：构建中十几个模块会先后查同一个文件，
   * 缓存比构建还短等同于无缓存。500 ms 略短于一次构建，跨构建能重新看到最新状态。
   *
   * 只用于“本进程不写、且不是唯一数据源”的读取路径。日志增量扫描这类
   * 必须立刻看到另一个进程追加内容的场景，直接用 statSync，不经过这里。
   */
  defaultTtlMs: 500,
  // 缓存上限：任务根里的文件数一般远小于该值，超出后整体清空，避免无界增长。
  maxEntries: 8_192,
});
// 本模块的可变状态。模块外不可见。
const state = {
  cache: new Map<string, { at: number; st: Stats | null }>(),
};

export class FsCacheUtils {
  private static instance: FsCacheUtils | null = null;

  static of(): FsCacheUtils {
    return (FsCacheUtils.instance ??= new FsCacheUtils());
  }

  /**
   * 取文件状态；不存在返回 null。
   *
   * @param file 绝对路径。
   * @param ttlMs 有效期，默认 {@link LIMITS.defaultTtlMs}。
   */
  statCached(file: string, ttlMs: number = LIMITS.defaultTtlMs): Stats | null {
    const hit = state.cache.get(file);
    if (hit && Date.now() - hit.at < ttlMs) return hit.st;
    let st: Stats | null = null;
    try {
      st = statSync(file);
    } catch {
      st = null;
    }
    if (state.cache.size >= LIMITS.maxEntries) state.cache.clear();
    state.cache.set(file, {at: Date.now(), st});
    return st;
  }

  // 文件是否存在。
  existsCached(file: string, ttlMs: number = LIMITS.defaultTtlMs): boolean {
    return this.statCached(file, ttlMs) !== null;
  }

  // 文件大小；不存在返回 0。
  sizeCached(file: string, ttlMs: number = LIMITS.defaultTtlMs): number {
    return this.statCached(file, ttlMs)?.size ?? 0;
  }

  // 写入后使该路径的缓存立即失效，下一次查询重新读盘。
  invalidatePath(file: string): void {
    state.cache.delete(file);
  }

  // 测试用：清空全部缓存。
  clearFsCache(): void {
    state.cache.clear();
  }
}
