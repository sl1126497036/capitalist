/**
 * 事件记录的字节索引：只记每行的位置与归属键，取用时按偏移读回原文。
 * 整份记录解析一次后随文件增长增量补齐，单次读取成本按行数计，与文件长短无关。
 */

import {closeSync, openSync, readSync, statSync} from "node:fs";
import {SourcesService} from "./SourcesService";

// 本文件的阈值。调整参数时只修改本处。
const LIMITS = Object.freeze({
  // 单次读入的块：解析逐块进行，不为整份记录分配缓冲区。
  chunkBytes: 2 * 1024 * 1024,
  // 归属键的长度上限：异常长的字段不进索引，避免一条坏记录撑大内存。
  keyMaxChars: 160,
  // 已解析行的缓存上限：超出时整体清空，下一次读取重建。
  // 同一行会被派单与进程两处查到，缓存让两次查询拿到同一个对象，
  // 上层的对象去重才继续有效（同一事件不至于因归属两条索引而显示两次）。
  rowCacheMax: 20_000,
});

// 申报受理记录的事件名本身不带派单键，按 msg 关联出处。
const MQ_TRIAGE = "mq_triage";

// 一行事件的索引项：位置、长度与归属键。
interface Slot {
  off: number;
  len: number;
  kind: string;
  dispatch: string;
  worker: string;
}

// 一个任务根的索引。`indexed` 是已解析到的字节偏移，始终对齐在行尾。
interface RootIndex {
  indexed: number;
  slots: Slot[];
  // 已解析的行：槽位序号 → 记录。读到才建，重建索引时一并丢弃。
  rows: Map<number, Record<string, unknown>>;
  byDispatch: Map<string, number[]>;
  byWorker: Map<string, number[]>;
  byKind: Map<string, number[]>;
}

export class EventIndexService {
  private static instance: EventIndexService | null = null;

  static of(): EventIndexService {
    return (EventIndexService.instance ??= new EventIndexService());
  }

  private readonly roots = new Map<string, RootIndex>();

  // 某张派单名下的全部事件，按记录顺序。
  byDispatch(root: string, id: string): Array<Record<string, unknown>> {
    const key = String(id ?? "");
    if (!key) return [];
    return this.rowsOf(root, (idx) => idx.byDispatch.get(key) ?? []);
  }

  // 某个工作进程名下的全部事件，按记录顺序。
  byWorker(root: string, id: string): Array<Record<string, unknown>> {
    const key = String(id ?? "");
    if (!key) return [];
    return this.rowsOf(root, (idx) => idx.byWorker.get(key) ?? []);
  }

  // 某类事件的全部记录。只用于条数有限的类别（如申报受理），不要用于工具流水。
  byKind(root: string, kind: string): Array<Record<string, unknown>> {
    const key = String(kind ?? "");
    if (!key) return [];
    return this.rowsOf(root, (idx) => idx.byKind.get(key) ?? []);
  }

  // 清空索引：记录被整体重写或换根时用。
  clear(root?: string): void {
    if (root) this.roots.delete(root);
    else this.roots.clear();
  }

  // 按槽位取行：索引定位置，行按槽位缓存，缺的现读。
  private rowsOf(
    root: string,
    pick: (idx: RootIndex) => number[],
  ): Array<Record<string, unknown>> {
    const idx = this.ensure(root);
    if (!idx) return [];
    const nums = pick(idx);
    if (!nums.length) return [];
    const file = SourcesService.of().eventsFile(root);
    this.readSlots(file, idx, nums);
    const rows: Array<Record<string, unknown>> = [];
    for (const n of nums) {
      const row = idx.rows.get(n);
      if (row) rows.push(row);
    }
    return rows;
  }

  // 取索引，必要时补齐新增的字节；文件被截断或替换时重建。
  private ensure(root: string): RootIndex | null {
    const file = SourcesService.of().eventsFile(root);
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      this.roots.delete(root);
      return null;
    }
    let idx = this.roots.get(root);
    if (!idx || idx.indexed > size) {
      idx = {
        indexed: 0,
        slots: [],
        rows: new Map(),
        byDispatch: new Map(),
        byWorker: new Map(),
        byKind: new Map(),
      };
      this.roots.set(root, idx);
    }
    if (size === idx.indexed) return idx;
    // 记录被整体重写（迁移改事件名会改变行长）时偏移全部失效，只能重建。
    if (size < idx.indexed || !this.tailIntact(file, idx)) {
      this.roots.delete(root);
      return this.ensure(root);
    }
    this.extend(file, idx, size);
    return idx;
  }

  // 末条槽位是否仍落在一条完整记录上：重写会导致字节错位。
  private tailIntact(file: string, idx: RootIndex): boolean {
    const last = idx.slots[idx.slots.length - 1];
    if (!last) return true;
    const buf = this.readRange(file, last.off, last.len);
    if (buf.length !== last.len) return false;
    const line = buf.toString("utf8").trim();
    if (!line.startsWith("{") || !line.endsWith("}")) return false;
    try {
      const parsed = JSON.parse(line) as unknown;
      return parsed !== null && typeof parsed === "object";
    } catch {
      return false;
    }
  }

  // 从 `indexed` 起解析到文件尾，只读取到最后一个换行：末行可能还在写，留到下一轮。
  private extend(file: string, idx: RootIndex, size: number): void {
    while (idx.indexed < size) {
      const span = Math.min(LIMITS.chunkBytes, size - idx.indexed);
      const buf = this.readRange(file, idx.indexed, span);
      if (!buf.length) return;
      const end = buf.lastIndexOf(0x0a);
      if (end < 0) return;
      let start = 0;
      for (let i = 0; i <= end; i += 1) {
        if (buf[i] !== 0x0a) continue;
        const line = buf.toString("utf8", start, i).trim();
        const len = i - start + 1;
        if (line.startsWith("{")) this.addSlot(idx, idx.indexed + start, len, line);
        start = i + 1;
      }
      idx.indexed += start;
    }
  }

  // 落在行首的一段字节；读不到时返回空缓冲。
  private readRange(file: string, from: number, span: number): Buffer {
    const buf = Buffer.allocUnsafe(span);
    let fd = -1;
    try {
      fd = openSync(file, "r");
      const read = readSync(fd, buf, 0, span, from);
      return read > 0 ? buf.subarray(0, read) : Buffer.alloc(0);
    } catch {
      return Buffer.alloc(0);
    } finally {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // 关闭失败不影响已读到的内容
        }
      }
    }
  }

  // 记一行：坏行、非对象跳过，不让一条损坏数据影响整份索引。
  private addSlot(idx: RootIndex, off: number, len: number, line: string): void {
    let e: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed === null || typeof parsed !== "object") return;
      e = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const slot: Slot = {
      off,
      len,
      kind: this.keyOf(e.event ?? e.kind),
      dispatch: this.keyOf(e.dispatch),
      worker: this.keyOf(e.worker),
    };
    /*
     * 只收能按归属查到的行：投影按派单、进程取事件，两者为空的记录原本也查不到。
     * 申报受理记录是例外，按 msg 关联出处，需要整类取出来。心跳与无归属的生长流水
     * 占记录九成以上，收入索引只增内存。
     */
    if (!slot.dispatch && !slot.worker && slot.kind !== MQ_TRIAGE) return;
    const at = idx.slots.length;
    idx.slots.push(slot);
    this.pushKey(idx.byKind, slot.kind, at);
    this.pushKey(idx.byDispatch, slot.dispatch, at);
    this.pushKey(idx.byWorker, slot.worker, at);
  }

  private pushKey(map: Map<string, number[]>, key: string, at: number): void {
    if (!key) return;
    const list = map.get(key);
    if (list) list.push(at);
    else map.set(key, [at]);
  }

  // 归属键：去首尾空白并截断，空串表示对应键在记录里不存在。
  private keyOf(v: unknown): string {
    if (v === null || v === undefined) return "";
    const s = String(v).trim();
    return s.length > LIMITS.keyMaxChars ? s.slice(0, LIMITS.keyMaxChars) : s;
  }

  // 按槽位读回原文：一次开文件，按偏移取行，已读过的槽位不再重复解析。
  private readSlots(file: string, idx: RootIndex, nums: number[]): void {
    const todo = nums.filter((n) => !idx.rows.has(n));
    if (!todo.length) return;
    if (idx.rows.size + todo.length > LIMITS.rowCacheMax) idx.rows.clear();
    let fd = -1;
    try {
      fd = openSync(file, "r");
    } catch {
      return;
    }
    try {
      for (const n of todo) {
        const slot = idx.slots[n];
        if (!slot) continue;
        const buf = Buffer.allocUnsafe(slot.len);
        const read = readSync(fd, buf, 0, slot.len, slot.off);
        if (read <= 0) continue;
        try {
          const parsed = JSON.parse(buf.toString("utf8", 0, read)) as unknown;
          if (parsed !== null && typeof parsed === "object") {
            idx.rows.set(n, parsed as Record<string, unknown>);
          }
        } catch {
          // 行在索引后被改写：跳过，不让一条坏行影响整段索引
        }
      }
    } finally {
      try {
        closeSync(fd);
      } catch {
        // 同上：关闭失败不影响已读到的内容
      }
    }
  }
}
