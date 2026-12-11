/**
 * 文件锁实现：基于 `.capitalist/` 下的锁文件完成获取、查询、释放与回收。
 *
 * 纯 Model 层，不引用 Service 或 API，也不依赖宿主环境。
 */

import {
  closeSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  writeSync
} from "node:fs";
import {createHash} from "node:crypto";
import {dirname, resolve} from "node:path";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {SleepUtils} from "../../kernel/util/SleepUtils";
import {locks, ledger} from "./PathLayoutModel";
// 本文件的阈值。调参只改本处。
const LIMITS = Object.freeze({

  defaultTtl: 600,
});
export type LockMode = "read" | "write";

// 单条锁。`depth` 用于重入，`beat` 用于判活。
export interface LockEntry {
  mode: LockMode;
  // 持有者：workerId（`CAPITALIST_WORKER_ID`）；用户手动加的锁是 `user`。
  holder: string;
  pid: number;
  // 原始路径（保留大小写，便于在界面上原样展示）。
  path: string;
  since: string;
  beat: string;
  // 秒。到期且持有者不存活时回收。
  ttl: number;
  depth: number;
  /**
   * 由一次工具调用申请、并应在下一次工具调用前释放的锁。
   *
   * hook 没有“执行后”生命周期点（只有 on_action），因此不存在“写入完成”的时刻。
   * 但工作进程的工具调用是串行的：下一次 on_action 到来时，上一次写操作必然已经做完。
   * 于是用 transient 标记，每次 on_action 开头先 `releaseTransient`，等价于“写完即放”。
   */
  transient?: boolean;
}

// 排队中的申请。`at` 决定先后，写优先按该时间比较。
export interface LockWaiter {
  path: string;
  mode: LockMode;
  holder: string;
  at: string;
}

export interface LockTable {
  version: 1;
  locks: Record<string, LockEntry>;
  queue: LockWaiter[];
}

export interface AcquireOpts {
  // 锁存活上限（秒）。
  ttlSec: number;
  // 读是否也进锁表（严格读）。
  strictRead: boolean;
  // 申请的是“一次工具调用”级别的锁，下一次调用前应被释放。
  transient?: boolean;
  /**
   * 记入锁表的 pid：持锁工作进程的 pid，不是 hook 自身的。
   *
   * hook 是宿主 fork 出来的短生命周期进程，写入完成即退出。若记录其 pid，判活恒为假，
   * 回收逻辑会误判持有者已退出，面板上也会显示成一个不存在的进程。调用方拿不到时
   * 才改用 `process.pid`。
   */
  pid?: number;
}

export interface AcquireResult {
  ok: boolean;
  mode: LockMode;
  path: string;
  // 冲突时：当前持有者。
  holder?: string | undefined;
  holderSince?: string | undefined;
  // 冲突时：建议等多久（毫秒）。
  waitMs?: number | undefined;
  // 冲突时：前面还有几个在等。
  ahead?: number | undefined;
  reason?: string | undefined;
}

export interface ReadMark {
  path: string;
  holder: string;
  mtime: number;
  size: number;
  sha: string;
  at: string;
}

export interface StaleResult {
  stale: boolean;
  why?: string;
  // 谁的改动：能从记录里认出最近写过的人就填上。
  by?: string;
}

export class FileLockModel {
  private static instance: FileLockModel | null = null;

  static of(): FileLockModel {
    return (FileLockModel.instance ??= new FileLockModel());
  }

  // 锁表路径。
  private lockTablePath(root: string): string {
    return locks.table(root);
  }

  // 元锁路径：保护锁表本身的读改写。
  private metaLockPath(root: string): string {
    return locks.metaLock(root);
  }

  // 读版本记录。
  private readLedgerPath(root: string): string {
    return locks.reads(root);
  }

  /**
   * 路径归一化成锁表的 key。
   *
   * Windows 上同一个文件可能以 `S:\a\b` / `s:\A\B` 出现两次，按原样当 key 会各锁一份，
   * 等同于无锁。所以 key 一律小写；展示用 entry 里保留的原始 `path`。
   */
  private lockKey(p: string): string {
    const abs = resolve(p);
    return process.platform === "win32" ? abs.toLowerCase() : abs;
  }

  private emptyTable(): LockTable {
    return {version: 1, locks: {}, queue: []};
  }

  // 元锁：跨进程互斥地读改写锁表。
  private withTableLock<T>(root: string, fn: () => T): T {
    const dir = locks.dir(root);
    try {
      mkdirSync(dir, {recursive: true});
    } catch {
      // 已存在
    }
    const mp = this.metaLockPath(root);
    const started = Date.now();
    let fd = -1;
    for (; ;) {
      try {
        fd = openSync(mp, "wx");
        break;
      } catch {
        if (Date.now() - started > 400) return fn(); // 未获取锁时直接执行一次，避免工具调用被阻塞
        SleepUtils.of().sleepSync(10 + Math.floor(Math.random() * 20));
      }
    }
    try {
      return fn();
    } finally {
      try {
        if (fd >= 0) closeSync(fd);
      } catch {
        // 关闭失败不影响释放：以删除锁文件为准
      }
      try {
        rmSync(mp, {force: true});
      } catch {
        // 锁文件删除失败时不阻断释放，残留由下次加锁覆盖
      }
    }
  }

  private readTable(root: string): LockTable {
    const p = this.lockTablePath(root);
    try {
      const raw = readFileSync(p, "utf8");
      const j = JSON.parse(raw) as Partial<LockTable>;
      return {
        version: 1,
        locks: j.locks && typeof j.locks === "object" ? (j.locks as Record<string, LockEntry>) : {},
        queue: Array.isArray(j.queue) ? (j.queue as LockWaiter[]) : [],
      };
    } catch {
      // 锁表不存在或损坏时按空表处理，避免阻断工具调用。
      return this.emptyTable();
    }
  }

  private writeTable(root: string, table: LockTable): void {
    const p = this.lockTablePath(root);
    const tmp = `${p}.tmp-${process.pid}`;
    try {
      mkdirSync(dirname(p), {recursive: true});
      writeFileSync(tmp, `${JSON.stringify(table, null, 1)}\n`, "utf8");
      renameSync(tmp, p);
    } catch {
      try {
        rmSync(tmp, {force: true});
      } catch {
        // 临时文件无法删除则保留，由启动清理处理
      }
    }
  }

  // 判活与同步睡眠实现在 `./process`，此处转发以保持既有导入路径可用。

  private expired(entry: LockEntry, now: number): boolean {
    const beat = Date.parse(entry.beat);
    if (!Number.isFinite(beat)) return true;
    const ttl = Number.isFinite(entry.ttl) && entry.ttl > 0 ? entry.ttl : LIMITS.defaultTtl;
    return now - beat > ttl * 1000;
  }

  /**
   * 冲突判定。
   *
   * 读与读永远不冲突（默认模式下读根本不进表）；写与任何模式冲突；
   * 同一持有者不算冲突（重入）。
   */
  private conflicts(entry: LockEntry | undefined, mode: LockMode, holder: string): boolean {
    if (!entry) return false;
    if (entry.holder === holder) return false;
    if (mode === "write") return true;
    return entry.mode === "write";
  }

  // 申请锁（不等待）。
  acquire(root: string, path: string, mode: LockMode, holder: string, opts: AcquireOpts): AcquireResult {
    // 默认模式下读不进锁表，并发读不承担锁表改写开销。
    if (mode === "read" && !opts.strictRead) {
      return {ok: true, mode, path};
    }
    const key = this.lockKey(path);
    return this.withTableLock(root, () => {
      const table = this.readTable(root);
      const now = Date.now();
      for (const [k, e] of Object.entries(table.locks)) {
        if (this.expired(e, now) && !ProcessStore.of().pidAlive(e.pid)) delete table.locks[k];
      }
      table.queue = table.queue.filter((w) => {
        const e = table.locks[this.lockKey(w.path)];
        // 排队者已持有锁或持有者已变更时，不应继续留在队列中。
        return !(e && e.holder === w.holder);
      });

      const cur = table.locks[key];
      const mine = cur && cur.holder === holder;

      if (!this.conflicts(cur, mode, holder)) {
        if (mine && cur) {
          cur.depth += 1;
          cur.beat = new Date(now).toISOString();
        } else {
          table.locks[key] = {
            mode,
            holder,
            pid: Number(opts.pid) > 0 ? Number(opts.pid) : process.pid,
            path: resolve(path),
            since: new Date(now).toISOString(),
            beat: new Date(now).toISOString(),
            ttl: opts.ttlSec,
            depth: 1,
            ...(opts.transient ? {transient: true} : {}),
          };
        }
        table.queue = table.queue.filter((w) => !(this.lockKey(w.path) === key && w.holder === holder));
        this.writeTable(root, table);
        return {ok: true, mode, path};
      }

      /*
       * 冲突：排队。写优先体现在“新读者不能越过已经在等的写者”，
       * 否则一直有读者进来，写者始终无法获得锁。
       */
      const aheadList = table.queue.filter((w) => this.lockKey(w.path) === key && w.holder !== holder);
      const aheadWriters = aheadList.filter((w) => w.mode === "write").length;
      const ahead = aheadList.length;
      if (!table.queue.some((w) => this.lockKey(w.path) === key && w.holder === holder && w.mode === mode)) {
        table.queue.push({path: resolve(path), mode, holder, at: new Date(now).toISOString()});
        // 队里只留最近的 40 条，防止异常情况下无限长。
        if (table.queue.length > 40) table.queue = table.queue.slice(-40);
        this.writeTable(root, table);
      }

      const since = cur?.since ?? "";
      const beat = cur ? Date.parse(cur.beat) : now;
      const ttl = cur && cur.ttl > 0 ? cur.ttl : LIMITS.defaultTtl;
      const ageLeftMs = Math.max(0, beat + ttl * 1000 - now);

      return {
        ok: false,
        mode,
        path,
        holder: cur?.holder ?? "",
        holderSince: since,
        // 建议等待：持有者剩余有效期的一半，封顶 5 秒；前面还有写者就再多等一轮。
        waitMs: Math.min(5000, Math.max(500, Math.round(ageLeftMs / 2))) + (mode === "read" ? aheadWriters * 500 : 0),
        ahead,
        reason: cur
          ? `${cur.holder} 正持有${cur.mode === "write" ? "写锁" : "读锁"}（自 ${since}）`
          : "排队中",
      };
    });
  }

  /**
   * 申请并在超时内轮询等待。
   *
   * 这是其他 worker 写入时需要等待的实现入口：hook 侧调用该函数，获取到锁即继续，获取不到即拒绝。
   * 轮询间隔从 120ms 起、每次 +80ms 退避，最多等到 `waitMs`。
   */
  acquireWithWait(
    root: string,
    path: string,
    mode: LockMode,
    holder: string,
    opts: AcquireOpts & { waitMs: number },
  ): AcquireResult {
    const deadline = Date.now() + Math.max(0, opts.waitMs);
    let last = this.acquire(root, path, mode, holder, opts);
    if (last.ok) return last;
    let gap = 120;
    while (Date.now() < deadline) {
      SleepUtils.of().sleepSync(Math.min(gap, Math.max(0, deadline - Date.now())));
      gap = Math.min(400, gap + 80);
      last = this.acquire(root, path, mode, holder, opts);
      if (last.ok) return last;
    }
    // 等待超时后移除本申请，否则后来者会误以为仍有人在排队。
    this.dropWaiter(root, path, holder, mode);
    return last;
  }

  private dropWaiter(root: string, path: string, holder: string, mode: LockMode): void {
    const key = this.lockKey(path);
    this.withTableLock(root, () => {
      const table = this.readTable(root);
      const before = table.queue.length;
      table.queue = table.queue.filter((w) => !(this.lockKey(w.path) === key && w.holder === holder && w.mode === mode));
      if (table.queue.length !== before) this.writeTable(root, table);
    });
  }

  // 释放指定持有者的 transient 锁（“写完即放”的实现方式）。
  releaseTransient(root: string, holder: string): number {
    return this.withTableLock(root, () => {
      const table = this.readTable(root);
      let n = 0;
      for (const [k, e] of Object.entries(table.locks)) {
        if (e.holder === holder && e.transient) {
          delete table.locks[k];
          n += 1;
        }
      }
      if (n > 0) {
        const freed = new Set(Object.keys(table.locks));
        table.queue = table.queue.filter((w) => !freed.has(this.lockKey(w.path)));
        this.writeTable(root, table);
      }
      return n;
    });
  }

  // 释放一层重入计数，减到 0 时删除锁文件。
  release(root: string, path: string, holder: string): boolean {
    const key = this.lockKey(path);
    return this.withTableLock(root, () => {
      const table = this.readTable(root);
      const entry = table.locks[key];
      if (!entry || entry.holder !== holder) return false;
      entry.depth -= 1;
      if (entry.depth > 0) {
        entry.beat = new Date().toISOString();
        this.writeTable(root, table);
        return false;
      }
      delete table.locks[key];
      table.queue = table.queue.filter((w) => this.lockKey(w.path) !== key);
      this.writeTable(root, table);
      return true;
    });
  }

  /**
   * 强制解锁（不检查持有者）。
   *
   * 仅在用户明确要求时使用：`capitalist lock release <path> --force`。适用于持有者进程仍在但已停滞、所占文件正被其他进程等待修改的情形，此时等待 TTL 到期过于缓慢。
   */
  forceRelease(root: string, path: string): boolean {
    const key = this.lockKey(path);
    return this.withTableLock(root, () => {
      const table = this.readTable(root);
      if (!table.locks[key]) return false;
      delete table.locks[key];
      table.queue = table.queue.filter((w) => this.lockKey(w.path) !== key);
      this.writeTable(root, table);
      return true;
    });
  }

  // 释放某个持有者的全部锁（worker 结束 / 判定失败时用）。
  releaseAll(root: string, holder: string): number {
    return this.withTableLock(root, () => {
      const table = this.readTable(root);
      let n = 0;
      for (const [k, e] of Object.entries(table.locks)) {
        if (e.holder === holder) {
          delete table.locks[k];
          n += 1;
        }
      }
      const before = table.queue.length;
      table.queue = table.queue.filter((w) => w.holder !== holder);
      if (n > 0 || table.queue.length !== before) this.writeTable(root, table);
      return n;
    });
  }

  /**
   * 回收：持有者进程已死、或心跳超过 ttl。
   *
   * 两个条件均满足才回收。仅超时一项不判定失败：visible 模式的工作进程不写心跳
   * （见 `WorkerRecord.mode`），单凭超时会回收仍在执行的进程。
   */
  reap(root: string): { reclaimed: { path: string; holder: string; why: string }[] } {
    return this.withTableLock(root, () => {
      const table = this.readTable(root);
      const now = Date.now();
      const out: { path: string; holder: string; why: string }[] = [];
      for (const [k, e] of Object.entries(table.locks)) {
        if (!this.expired(e, now)) continue;
        if (ProcessStore.of().pidAlive(e.pid)) continue;
        out.push({path: e.path, holder: e.holder, why: `心跳超时且进程号 ${e.pid} 已退出`});
        delete table.locks[k];
      }
      if (out.length > 0) {
        const freed = new Set(out.map((x) => this.lockKey(x.path)));
        table.queue = table.queue.filter((w) => !freed.has(this.lockKey(w.path)));
        this.writeTable(root, table);
      }
      return {reclaimed: out};
    });
  }

  // 锁表快照（面板 / `capitalist lock status`）。
  lockStatus(root: string, only?: string): { locks: LockEntry[]; queue: LockWaiter[] } {
    const table = this.readTable(root);
    const all = Object.values(table.locks);
    const locks = only ? all.filter((e) => this.lockKey(e.path) === this.lockKey(only)) : all;
    return {locks, queue: table.queue};
  }

  // 某路径当前是否被其他持有者持有写锁（用于调度亲和）。
  writeHolderOf(root: string, path: string): LockEntry | null {
    const table = this.readTable(root);
    const e = table.locks[this.lockKey(path)];
    return e && e.mode === "write" ? e : null;
  }

  private shaOf(buf: Buffer): string {
    return createHash("sha1").update(buf).digest("hex").slice(0, 12);
  }

  // 登记“谁在什么版本上读过该文件”。
  noteRead(root: string, holder: string, path: string): void {
    try {
      const abs = resolve(path);
      const st = statSync(abs);
      const buf = readFileSync(abs);
      const mark: ReadMark = {
        path: abs,
        holder,
        mtime: st.mtimeMs,
        size: st.size,
        sha: this.shaOf(buf),
        at: new Date().toISOString(),
      };
      const p = this.readLedgerPath(root);
      mkdirSync(dirname(p), {recursive: true});
      const fd = openSync(p, "a");
      try {
        writeSync(fd, `${JSON.stringify(mark)}\n`);
      } finally {
        closeSync(fd);
      }
    } catch {
      // 文件不存在 / 无权限：不登记，写入时也不会因“未读过”被拦截
    }
  }

  // 取某持有者对某文件最近一次读到的版本。
  lastRead(root: string, holder: string, path: string): ReadMark | null {
    const p = this.readLedgerPath(root);
    if (!existsSync(p)) return null;
    const key = this.lockKey(path);
    try {
      const lines = readFileSync(p, "utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (!line || !line.trim()) continue;
        const m = JSON.parse(line) as ReadMark;
        if (m.holder === holder && this.lockKey(m.path) === key) return m;
      }
    } catch {
      // 记录损坏时视为未读过
    }
    return null;
  }

  // 写之前校验：我读到的版本是否仍为当前版本。
  checkStale(root: string, holder: string, path: string): StaleResult {
    const mark = this.lastRead(root, holder, path);
    if (!mark) return {stale: false};
    try {
      const abs = resolve(path);
      const st = statSync(abs);
      if (st.mtimeMs === mark.mtime && st.size === mark.size) return {stale: false};
      const now = this.shaOf(readFileSync(abs));
      if (now === mark.sha) return {stale: false};
      const other = this.recentWriter(root, path, holder);
      return {
        stale: true,
        why: `读取时的文件版本已过期，请重新读取后再写入`,
        ...(other ? {by: other} : {}),
      };
    } catch {
      // 文件已删除时由调用方按新建处理，此处不判 stale
      return {stale: false};
    }
  }

  // 一条事件是否记录了“其他进程写入了我正在写入的文件”。判断不依据时间，只依据事件本身。
  private isOtherWriteOf(e: Record<string, unknown>, key: string, holder: string): boolean {
    const worker = String(e.worker ?? "");
    if (!worker || worker === holder) return false;
    const file = String((e.file as string) ?? "");
    if (!file || this.lockKey(file) !== key) return false;
    return /write/i.test(String(e.tool ?? ""));
  }

  // 从事件记录查找最近写过该文件的其他进程，用于生成拒绝理由；找不到时返回空串。
  private recentWriter(root: string, path: string, holder: string): string {
    const key = this.lockKey(path);
    try {
      const p = ledger.events(root);
      if (!existsSync(p)) return "";
      const lines = readFileSync(p, "utf8").split("\n");
      for (let i = lines.length - 1; i >= Math.max(0, lines.length - 400); i -= 1) {
        const line = lines[i];
        if (!line || !line.trim()) continue;
        const e = JSON.parse(line) as Record<string, unknown>;
        const w = String(e.worker ?? "");
        if (this.isOtherWriteOf(e, key, holder)) return w;
      }
    } catch {
      // 读记录失败时不判占用者，返回空串交由调用方处理
    }
    return "";
  }
}
