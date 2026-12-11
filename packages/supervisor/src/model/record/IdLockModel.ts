/** 取号临界区锁（跨进程租约文件）：排他、进程内可重入、到期接管、失败即报错。只服务编号发行（任务号、派发序、进程号），
 *  文件互斥见 `FileLockModel.ts`。放在 model 而非 `kernel/util`：需要写租约文件、需要判断持有进程是否存活，属于存储原语而非纯计算。
 *  方法名沿用 `withNoLock` 的历史命名，"No" 指号。 */

import {closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {basename, dirname, join} from "node:path";


import {locks as locksLoc} from "./PathLayoutModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {SleepUtils} from "../../kernel/util/SleepUtils";


// 本文件的阈值。调参只改本处。
const LIMITS = Object.freeze({
  // 锁文件有效期（毫秒）。持有进程已退出时立即接管，到期且不响应也接管。
  ttlMs: 5000,
  // 首次之外的额外重试次数。
  retries: 5,
  // 每次重试的等待间隔（毫秒）。
  waitMs: 40,
});


// 本模块的可变状态。模块外不可见。
const state = {
  // 进程内已持有的锁：`root|key` -> 重入深度、令牌、锁文件路径。
  held: new Map<string, { depth: number; token: string; path: string }>(),
};


// 取号锁已被占用，重试次数也已用尽；调用方据此判定本次取号失败。
export class IdLockTimeoutError extends Error {
  constructor(
    // 未能获取的锁键。
    readonly key: string,
    // 从首次尝试到放弃共等待的毫秒数。
    readonly waitedMs: number,
  ) {
    super(`取号超时：重试后仍未取得锁，请稍后重试`);
    this.name = "IdLockTimeoutError";
  }
}


// 同一调用链试图持有第二把不同 key 的锁。属于设计禁止的用法，直接失败而非等待。
export class IdLockNestingError extends Error {
  constructor(
    readonly holding: string[],
    readonly want: string,
  ) {
    super(`取号锁不得嵌套：已持有 ${holding.join("、")}，又申请 ${want}`);
    this.name = "IdLockNestingError";
  }
}


// 锁文件内容。
interface LockHolder {
  // 锁键。
  key: string;
  // 本次持有的唯一令牌：释放时比对，避免删除后来者接管后的新锁。
  token: string;
  // 持有者进程号。
  pid: number;
  // 取得时刻（毫秒）。
  at: number;
  // 到期时刻（毫秒）。到期且持有者不存活即可接管。
  expires_at: number;
}


export interface IdLockOptions {
  // 锁存活上限（毫秒）。持有者停滞时，到期即可接管。
  ttlMs?: number;
  // 首次之外的额外重试次数。
  retries?: number;
  // 每次重试的等待间隔（毫秒）。
  waitMs?: number;
}


// 已释放锁文件的归档目录名（与锁文件同级的 `released/`）。
const PARK_DIRNAME = "released";

export class IdLockModel {
  private static instance: IdLockModel | null = null;

  static of(): IdLockModel {
    return (IdLockModel.instance ??= new IdLockModel());
  }

  // 锁文件路径：`<root>/.capitalist/locks/no-<key>.lock`。key 只保留文件名安全字符。
  private lockPath(root: string, key: string): string {
    const safe = String(key)
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .slice(0, 64) || "unnamed";
    return locksLoc.lease(root, `no-${safe}`);
  }

  private readHolder(path: string): LockHolder | null {
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<LockHolder> | null;
      if (!raw || typeof raw !== "object") return null;
      return {
        key: String(raw.key ?? ""),
        token: String(raw.token ?? ""),
        pid: Number(raw.pid ?? 0),
        at: Number(raw.at ?? 0),
        expires_at: Number(raw.expires_at ?? 0),
      };
    } catch {
      return null;
    }
  }

  // 建锁文件。`wx` 保证同一时刻只有一个创建者成功。
  private tryCreate(path: string, key: string, token: string, ttlMs: number): boolean {
    let fd = -1;
    try {
      mkdirSync(dirname(path), {recursive: true});
      fd = openSync(path, "wx");
      const holder: LockHolder = {
        key,
        token,
        pid: process.pid,
        at: Date.now(),
        expires_at: Date.now() + ttlMs,
      };
      writeSync(fd, `${JSON.stringify(holder)}\n`);
      closeSync(fd);
      return true;
    } catch (e) {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // 已关闭或写失败：由后面的归档步骤处理。
        }
        // 建文件后写失败：将半成品移出主路径，避免下一位读到空内容。
        IdLockModel.of().park(path);
      }
      if ((e as NodeJS.ErrnoException)?.code === "EEXIST") return false;
      throw e;
    }
  }

  // 锁是否失效（持有者退出、到期，或内容损坏且文件足够旧）。
  private staleReason(path: string, holder: LockHolder | null, ttlMs: number): string {
    const now = Date.now();
    if (holder) {
      const alive = ProcessStore.of().pidAlive(holder.pid);
      if (Number.isFinite(holder.expires_at) && holder.expires_at > now && alive) return "";
      if (!alive) return `持有进程 ${holder.pid} 已退出`;
      if (Number.isFinite(holder.expires_at) && holder.expires_at <= now) return `锁已到期（${holder.expires_at}）`;
    }
    // 内容无法解析：可能是刚创建尚未写完。按文件年龄判定，足够旧才视为残留。
    try {
      const ageMs = now - statSync(path).mtimeMs;
      if (ageMs > ttlMs) return `锁文件残留 ${Math.round(ageMs)}ms`;
    } catch {
      // 文件已消失：交给下一轮 tryCreate。
    }
    return "";
  }

  /**
   * 接管失效锁。
   *
   * 先将当前文件原子改名到唯一临时名，再核对改名后得到的是否为判定失效的锁文件：
   * - 一致，删除，调用方重新创建；
   * - 不一致（期间被其他进程换成新锁），原样放回，放弃本次接管。
   *
   * @param seenToken 判定失效时读到的令牌；空串表示当时文件内容不可读。
   */
  private takeover(path: string, seenToken: string): boolean {
    const trash = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.stale`;
    try {
      renameSync(path, trash);
    } catch {
      return false;
    }
    const moved = IdLockModel.of().readHolder(trash);
    if (moved && seenToken && moved.token !== seenToken) {
      try {
        renameSync(trash, path);
      } catch {
        // 无法放回说明原路径已有新锁，归档临时文件即可。
      }
      IdLockModel.of().park(trash);
      return false;
    }
    IdLockModel.of().park(trash);
    return true;
  }

  /**
   * 将锁文件移出主路径。
   *
   * 用 `rename` 而不是 `unlink`：本机安全策略会拦截删除动作，`unlink` 失败会让锁文件永远留在
   * 主路径上，后来者只能等到 TTL 到期才能接管，表现为取号持续超时。移动到同级归档目录不触发
   * 删除拦截，主路径立刻空出，锁仍然是一次性的。
   *
   * 归档文件不自动清理；每次派单取号一次，堆积量可控，需要时由使用者清理。
   */
  private park(path: string): boolean {
    const dir = join(dirname(path), PARK_DIRNAME);
    try {
      mkdirSync(dir, {recursive: true});
    } catch {
      // 目录已存在或无法创建：rename 仍可能在原目录完成。
    }
    const dest = join(dir, `${basename(path)}.${Date.now()}.${randomUUID().slice(0, 8)}`);
    try {
      renameSync(path, dest);
      return true;
    } catch {
      // 归档目录不可写时回退到删除；删除被策略拦截也不影响正确性，TTL 机制会兜底。
    }
    try {
      unlinkSync(path);
      return true;
    } catch {
      return false;
    }
  }

  // 释放：只处理本进程持有的锁（令牌一致才释放）。
  private release(path: string, token: string): void {
    const holder = IdLockModel.of().readHolder(path);
    if (holder && holder.token !== token) return;
    IdLockModel.of().park(path);
  }

  // 抢占过期锁后重建：其他进程已接管时不重试，回到等待。
  private tryTakeoverAndCreate(
    path: string,
    key: string,
    token: string,
    holder: LockHolder | null,
    ttlMs: number,
  ): boolean {
    if (!IdLockModel.of().takeover(path, holder?.token ?? "")) return false;
    return IdLockModel.of().tryCreate(path, key, token, ttlMs);
  }

  /**
   * 在取号锁内执行 `fn`。三条硬约束，违反任何一条均会在别处导致数据错乱，而不是在这里变慢：不嵌套（同一调用链同时持有两把不同
   * key 的锁直接抛 `IdLockNestingError`，一律“取一把、执行、释放、再取下一把”，因此没有环路等待）；到期自动释放（锁文件写 `expires_at`，
   * 持有者已退出或到期不响应则后来者接管）；获取失败即报错（抛 `IdLockTimeoutError`，调用方如实上报失败，不静默降级、不自行推算可能冲突的编号）。
   * @param key 锁键：`task-no` / `dispatch-<任务号>` / `worker-<任务号>`，键带任务号使不同任务互不排队。
   * @param fn 临界区，必须同步：Node 单线程下同步段不会被打断，跨进程由锁文件保证互斥。
   * @throws {IdLockNestingError} 已持有其他 key 时再次申请。@throws {IdLockTimeoutError} 重试用尽仍被占用。
   */
  withNoLock<T>(root: string, key: string, fn: () => T, opts: IdLockOptions = {}): T {
    const o: Required<IdLockOptions> = {...LIMITS, ...opts};
    const mapKey = `${root}|${key}`;
    const mine = state.held.get(mapKey);

    // 同 key 重入：外层已持有，直接进入临界区，退出时只减深度。
    if (mine) {
      mine.depth += 1;
      try {
        return fn();
      } finally {
        mine.depth -= 1;
        if (mine.depth <= 0) {
          state.held.delete(mapKey);
          IdLockModel.of().release(mine.path, mine.token);
        }
      }
    }

    // 跨 key 嵌套容易导致死锁，直接拒绝，不做等待。
    if (state.held.size > 0) {
      throw new IdLockNestingError([...state.held.keys()].map((k) => k.slice(k.indexOf("|") + 1)), key);
    }

    const path = IdLockModel.of().lockPath(root, key);
    const token = randomUUID();
    const startedAt = Date.now();
    let got = false;

    for (let attempt = 0; attempt <= o.retries; attempt += 1) {
      if (IdLockModel.of().tryCreate(path, key, token, o.ttlMs)) {
        got = true;
        break;
      }
      // 未过期就不抢占；过期则接管后立即重建一次。
      const holder = IdLockModel.of().readHolder(path);
      if (IdLockModel.of().staleReason(path, holder, o.ttlMs) && IdLockModel.of().tryTakeoverAndCreate(path, key, token, holder, o.ttlMs)) {
        got = true;
        break;
      }
      if (attempt < o.retries) SleepUtils.of().sleepSync(o.waitMs);
    }

    if (!got) throw new IdLockTimeoutError(key, Date.now() - startedAt);

    state.held.set(mapKey, {depth: 1, token, path});
    try {
      return fn();
    } finally {
      const cur = state.held.get(mapKey);
      if (cur) {
        cur.depth -= 1;
        if (cur.depth <= 0) {
          state.held.delete(mapKey);
          IdLockModel.of().release(path, token);
        }
      }
    }
  }

  // 进程内是否持有指定锁（用于诊断与自测）。
  holdsNoLock(root: string, key: string): boolean {
    return state.held.has(`${root}|${key}`);
  }
}
