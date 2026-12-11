/**
 * 跨进程目录锁：`<file>.lock` 目录建成功即持锁，删除即释放；只做加锁与残留判定，不涉及业务对象。
 * 放在 record 层是因为记录、插话队列与直连通道共用同一把锁，落到 dispatch 会让 channel 反向依赖。
 */

import {mkdirSync, rmSync, statSync} from "node:fs";
import {SleepUtils} from "../../kernel/util/SleepUtils";

/**
 * 本文件的阈值。调参只改本处。
 * 本阈值从文件锁迁移而来，取值不变。
 */
const LIMITS = Object.freeze({
  // 锁目录超过限定时长即视为持锁进程崩溃后留下的残留。
  lockStaleMs: 10_000,
});

export class DirLockModel {
  private static instance: DirLockModel | null = null;

  static of(): DirLockModel {
    return (DirLockModel.instance ??= new DirLockModel());
  }

  // 锁目录的存在时长是否超过判定为残留的阈值；stat 失败时按未过期处理，不删除其他进程的锁。
  lockIsStale(lock: string): boolean {
    try {
      return Date.now() - statSync(lock).mtimeMs > LIMITS.lockStaleMs;
    } catch {
      return false;
    }
  }

  // 跨进程小锁。
  withFileLock<T>(file: string, fn: () => T): { ok: true; value: T } | { ok: false } {
    const lock = `${file}.lock`;
    const deadline = Date.now() + 1500;
    for (; ;) {
      try {
        mkdirSync(lock);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") return {ok: false};
        if (Date.now() > deadline) {
          if (!this.lockIsStale(lock)) return {ok: false};
          try {
            rmSync(lock, {recursive: true, force: true});
          } catch {
            return {ok: false};
          }
          continue;
        }
        SleepUtils.of().sleepSync(20);
      }
    }
    try {
      return {ok: true, value: fn()};
    } finally {
      try {
        rmSync(lock, {recursive: true, force: true});
      } catch {
        // 锁目录已被清除，不影响结果
      }
    }
  }
}
