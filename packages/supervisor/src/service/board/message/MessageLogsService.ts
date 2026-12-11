/** 工作进程日志读取：尾部增量、事件切块与空闲判定。结果按文件缓存。 */

import {LogChunkService} from "./LogChunkService";
import {closeSync, existsSync, openSync, readSync, statSync} from "node:fs";


import {FsCacheUtils} from "../../../kernel/util/FsCacheUtils";
import {TailUtils} from "../../../kernel/util/TailUtils";
import {WorkerLogService, type WorkerLogParts, type WorkerLogStep} from "../../worker/WorkerLogService";


// 只取到最后一个换行，避免多字节 UTF-8 被切出半个汉字；单次最多 maxBytes。

// 本文件的阈值。调整参数时只需修改此处。
export const LIMITS = Object.freeze({
  newWorkerTailBytes: 2_048,
  lineScanBytes: 4_096,
  // 规则、过滤表与事件展开在 workerLog.ts，本处只将文件读取为行。
  logEventsTailBytes: 2 * 1024 * 1024,
  // 单次增量超过上限时按尾部窗口重建。
  logIncrementalMaxBytes: 8 * 1024 * 1024,
  // 保留预算按字符数计算，三个通道各自独立。
  logPartsMaxChars: 4_000_000,
  // 工具结果只与最近的调用关联，超出窗口的旧结果不再保留。
  logResultsMax: 200,
  // 日志在 3 秒窗口内更新即视为正在输出。
  freshLogSec: 3,
  chunkFallback: 16,
  logTailBytes: 512 * 1024,
  logTailLines: 4000,
  // 日志尾部内容缓存的容量上限：超出时按插入顺序淘汰最早的若干条。
  tailCacheMax: 256,
  // 按时间回溯读取事件：起始窗口 512 KB，未覆盖目标时间点时按四倍扩窗，上限 16 MB
  // （空转流水下 512 KB 只够几十分钟，按需扩窗不受此限，但也不能无界读整份记录）。
  sinceInitialBytes: 512 * 1024,
  sinceMaxBytes: 16 * 1024 * 1024,
});


// 本模块的可变状态。模块外不可见。
const state = {
  workerEventsCache: new Map<string, WorkerLogCursor>(),
  logTailCache: new Map<string, { key: string; lines: string[] }>(),
  tailRowsCache: new Map<string, { key: string; rows: Array<Record<string, unknown>> }>(),
};


export interface WorkerLogCursor {
  from: number;
  offset: number;
  parts: WorkerLogParts;
}

export class MessageLogsService {
  private static instance: MessageLogsService | null = null;

  static of(): MessageLogsService {
    return (MessageLogsService.instance ??= new MessageLogsService());
  }

  readDelta(file: string, from: number, maxBytes = 16_384): { text: string; next: number } {
    try {
      const size = statSync(file).size;
      const start = size < from ? 0 : from;
      if (size <= start) return {text: "", next: start};

      const want = Math.min(size - start, maxBytes);
      const buf = Buffer.alloc(want);
      const handle = openSync(file, "r");
      let read = 0;
      try {
        // 按返回值而非请求量取内容：短读时缓冲区尾部是零字节。
        read = readSync(handle, buf, 0, want, start);
      } finally {
        closeSync(handle);
      }
      if (read <= 0) return {text: "", next: start};

      const raw = buf.subarray(0, read).toString("utf8");
      const nl = raw.lastIndexOf("\n");
      if (nl < 0) {
        return read < maxBytes ? {text: "", next: start} : {text: raw, next: start + read};
      }
      const text = raw.slice(0, nl + 1);
      return {text, next: start + Buffer.byteLength(text, "utf8")};
    } catch {
      return {text: "", next: from};
    }
  }

  fileSize(file: string): number {
    return FsCacheUtils.of().sizeCached(file);
  }

  alignToLine(file: string, from: number): number {
    if (from <= 0) return 0;
    const back = Math.min(from, LIMITS.lineScanBytes);
    const buf = Buffer.alloc(back);
    try {
      const handle = openSync(file, "r");
      let read = 0;
      try {
        read = readSync(handle, buf, 0, back, from - back);
      } finally {
        closeSync(handle);
      }
      if (read <= 0) return from;
      const nl = buf.subarray(0, read).lastIndexOf(0x0a);
      return nl >= 0 ? from - back + nl + 1 : 0;
    } catch {
      return from;
    }
  }

  capByChars(lines: string[], budget: number): string[] {
    let total = 0;
    let i = lines.length;
    while (i > 0) {
      const len = lines[i - 1]?.length ?? 0;
      if (total + len > budget) break;
      total += len;
      i -= 1;
    }
    return i === 0 ? lines : lines.slice(i);
  }

  // 步骤按正文与参数的长度计费，从尾部保留，使最近的输出优先保留。
  capSteps(steps: WorkerLogStep[]): WorkerLogStep[] {
    let total = 0;
    let i = steps.length;
    while (i > 0) {
      const s = steps[i - 1]!;
      const len = (s.text?.length ?? 0) + (s.cmd?.length ?? 0) + (s.brief?.length ?? 0) + 32;
      if (total + len > LIMITS.logPartsMaxChars) break;
      total += len;
      i -= 1;
    }
    return i === 0 ? steps : steps.slice(i);
  }

  capParts(parts: WorkerLogParts): WorkerLogParts {
    // 正文被截断时，时间数组按同样长度丢弃头部，保持两边同索引。
    const cut = (lines: string[], times: number[]): { lines: string[]; times: number[] } => {
      const kept = MessageLogsService.of().capByChars(lines, LIMITS.logPartsMaxChars);
      const drop = lines.length - kept.length;
      return {lines: kept, times: drop > 0 ? times.slice(drop) : times};
    };
    const text = cut(parts.text, parts.textTimes);
    const think = cut(parts.thinking, parts.thinkingTimes);
    return {
      text: text.lines,
      textTimes: text.times,
      tools: MessageLogsService.of().capByChars(parts.tools, LIMITS.logPartsMaxChars),
      thinking: think.lines,
      thinkingTimes: think.times,
      debug: MessageLogsService.of().capByChars(parts.debug, LIMITS.logPartsMaxChars),
      hidden: parts.hidden,
      steps: MessageLogsService.of().capSteps(parts.steps),
      results: parts.results.slice(-LIMITS.logResultsMax),
      stream: parts.stream,
      ...(parts.lastAction !== undefined ? {lastAction: parts.lastAction} : {}),
    };
  }

  /**
   * 起点是否落在行首：前一字节为换行即算。
   *
   * 读不到时按不在行首处理，让调用方退到下一个换行之后，宁可少一行也不切出半行 UTF-8。
   */
  private startsAtLine(fd: number, start: number): boolean {
    if (start <= 0) return true;
    const one = Buffer.alloc(1);
    try {
      return readSync(fd, one, 0, 1, start - 1) === 1 && one[0] === 0x0a;
    } catch {
      return false;
    }
  }

  /**
   * 从中间起读时退到第一个换行之后并前移偏移；末尾未完成的行留给下一次。
   *
   * 起点已在行首时保留首行：增量游标记的是上一片末尾换行之后的位置，正好落在行首，
   * 无条件回退每轮会丢失一行新内容。
   */
  readLogRange(
    file: string,
    start: number,
    end: number,
  ): { text: string; offset: number; consumed: number } {
    if (end <= start) return {text: "", offset: start, consumed: start};
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(end - start);
      // readSync 不保证一次读满；Windows 上日志由另一进程持有写句柄时更常见，短读时补齐。
      let read = 0;
      while (read < buf.length) {
        const n = readSync(fd, buf, read, buf.length - read, start + read);
        if (n <= 0) break;
        read += n;
      }
      const view = read === buf.length ? buf : buf.subarray(0, read);
      let from = 0;
      if (start > 0 && !MessageLogsService.of().startsAtLine(fd, start)) {
        const nl = view.indexOf(0x0a);
        if (nl < 0) return {text: "", offset: start, consumed: start};
        from = nl + 1;
      }
      const lastNl = view.lastIndexOf(0x0a);
      const upto = lastNl >= from ? lastNl + 1 : from;
      return {
        text: view.subarray(from, upto).toString("utf8"),
        offset: start + from,
        consumed: start + upto,
      };
    } finally {
      closeSync(fd);
    }
  }

  readWorkerEvents(file: string, maxTailBytes: number = LIMITS.logEventsTailBytes): WorkerLogParts {
    /**
     * 日志由工作进程追加，大小必须现读。
     *
     * 走 {@link statCached} 会命中 500ms 内的旧大小，同一轮里与 `fileSize` / `logIdleSec` 读出两个值，
     * 增量游标停在旧偏移上，新写入的内容要等下一轮才出现。
     */
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return WorkerLogService.of().parseWorkerLog([]);
    }

    const needFrom = Math.max(0, size - Math.max(64 * 1024, maxTailBytes));

    const prev = state.workerEventsCache.get(file);
    let start: number;
    let reuse: WorkerLogCursor | undefined = prev;
    if (!prev) {
      start = needFrom;
    } else if (size < prev.offset) {
      // 文件变短即截断或被替换，游标作废。
      start = needFrom;
      reuse = undefined;
    } else if (needFrom < prev.from) {
      start = needFrom;
      reuse = undefined;
    } else if (size - prev.offset > LIMITS.logIncrementalMaxBytes) {
      start = needFrom;
      reuse = undefined;
    } else {
      start = prev.offset;
    }
    if (reuse && start === reuse.offset && size === reuse.offset) return reuse.parts;

    let range: { text: string; offset: number; consumed: number };
    try {
      range = MessageLogsService.of().readLogRange(file, start, size);
    } catch {
      // 读失败时退回上一份结果，不清空已显示内容。
      return reuse?.parts ?? WorkerLogService.of().parseWorkerLog([]);
    }

    /**
     * 模式只升不降。
     *
     * 已判为 stream 的日志整片强制沿用该模式，避免不含事件行的分片被误判成纯文本。
     * 尚未判为 stream 时不强制，交给本片自行判定：工作进程先输出启动横幅（`[launch]` 与 `serve 0`）
     * 再启动 CLI，首个事件行需要数秒后才到达，首读落在横幅上会判成纯文本；若将该结论固定下来，
     * 此后每个增量分片均按纯文本处理，事件行全部进 debug，正文、工具与思考永远为空。
     */
    const chunk = WorkerLogService.of().parseWorkerLog(range.text.split("\n"), reuse?.parts.stream ? {stream: true} : {});

    let parts: WorkerLogParts;
    if (reuse && start === reuse.offset) {
      const lastAction = chunk.lastAction !== undefined ? chunk.lastAction : reuse.parts.lastAction;
      parts = MessageLogsService.of().capParts({
        text: [...reuse.parts.text, ...chunk.text],
        textTimes: [...reuse.parts.textTimes, ...chunk.textTimes],
        tools: [...reuse.parts.tools, ...chunk.tools],
        thinking: [...reuse.parts.thinking, ...chunk.thinking],
        thinkingTimes: [...reuse.parts.thinkingTimes, ...chunk.thinkingTimes],
        debug: [...reuse.parts.debug, ...chunk.debug],
        hidden: reuse.parts.hidden + chunk.hidden,
        // 分片各自解析时看不到上一片末尾的正文，收尾回放要按拼接后的序列再过滤一次。
        steps: WorkerLogService.of().dropEchoTail([...reuse.parts.steps, ...chunk.steps]),
        results: [...reuse.parts.results, ...chunk.results],
        // 逐片合并同样只升不降：本片识别出事件行即转为 stream，已判错的部分维持不变。
        stream: reuse.parts.stream || chunk.stream,
        ...(lastAction !== undefined ? {lastAction} : {}),
      });
    } else {
      // 首轮与重建的结果不拼接，直接替换。
      parts = MessageLogsService.of().capParts({
        text: chunk.text,
        textTimes: chunk.textTimes,
        tools: chunk.tools,
        thinking: chunk.thinking,
        thinkingTimes: chunk.thinkingTimes,
        debug: chunk.debug,
        hidden: chunk.hidden,
        steps: chunk.steps,
        results: chunk.results,
        stream: chunk.stream,
        ...(chunk.lastAction !== undefined ? {lastAction: chunk.lastAction} : {}),
      });
    }
    state.workerEventsCache.set(file, {
      from: Math.min(start, reuse?.from ?? start),
      offset: range.consumed,
      parts,
    });
    MessageLogsService.of().trimWorkerEventsCache();
    return parts;
  }

  trimWorkerEventsCache(): void {
    if (state.workerEventsCache.size <= 512) return;
    let n = 0;
    for (const k of state.workerEventsCache.keys()) {
      state.workerEventsCache.delete(k);
      if ((n += 1) >= 128) break;
    }
  }

  readWorkerLog(file: string): string[] {
    try {
      if (!existsSync(file)) return [];
      const st = statSync(file);
      const key = `${st.size}:${st.mtimeMs}`;
      const hit = state.logTailCache.get(file);
      if (hit !== undefined && hit.key === key) return hit.lines;
      const lines = LogChunkService.of().meaningfulLines(
        TailUtils.of().tailBytes(file, LIMITS.logTailBytes)
          .split("\n")
          .map((l) => l.replace(/\r$/, "")),
      ).slice(-LIMITS.logTailLines);
      state.logTailCache.set(file, {key, lines});
      if (state.logTailCache.size > LIMITS.tailCacheMax) {
        let n = 0;
        for (const k of state.logTailCache.keys()) {
          state.logTailCache.delete(k);
          if ((n += 1) >= 128) break;
        }
      }
      return lines;
    } catch {
      return [];
    }
  }

  readJsonlFromTail(file: string, maxBytes: number): Array<Record<string, unknown>> {
    let key: string;
    try {
      const st = statSync(file);
      key = `${st.mtimeMs}:${st.size}:${maxBytes}`;
    } catch {
      return [];
    }
    const hit = state.tailRowsCache.get(file);
    if (hit && hit.key === key) return hit.rows;

    const rows = TailUtils.of().tailJsonRows(file, Number.POSITIVE_INFINITY, maxBytes);
    if (state.tailRowsCache.size > 64) state.tailRowsCache.clear();
    state.tailRowsCache.set(file, {key, rows});
    return rows;
  }

  // 取文件尾部的记录，直到覆盖时间点 `sinceTs`（秒）。
  // 尾部窗口按字节切，空转流水多时固定窗口只够几十分钟，按时间做的统计会静默少算；
  // 这里从 512 KB 起按四倍扩窗，覆盖到或触到上限即停，开销不随文件总长增长。
  readJsonlSince(file: string, sinceTs: number, maxBytes = LIMITS.sinceMaxBytes): Array<Record<string, unknown>> {
    let window = Math.min(LIMITS.sinceInitialBytes, maxBytes);
    for (; ;) {
      const rows = MessageLogsService.of().readJsonlFromTail(file, window);
      if (!rows.length) return rows;
      if (window >= maxBytes || window >= MessageLogsService.of().sizeOf(file)) return rows;
      const oldest = rows[0];
      if (oldest && MessageLogsService.of().tsOf(oldest) <= sinceTs) return rows;
      window = Math.min(maxBytes, window * 4);
    }
  }

  // 文件字节数；读不到时按 0 处理，等价于“已是全量”。
  private sizeOf(file: string): number {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  }

  // 一条事件的秒级时间戳：优先取写入时记下的 `at_ts`，缺字段时回退解析 `at`。
  private tsOf(row: Record<string, unknown>): number {
    const ts = Number(row?.at_ts);
    if (Number.isFinite(ts) && ts > 0) return ts;
    const parsed = Date.parse(String(row?.at ?? ""));
    return Number.isFinite(parsed) ? parsed / 1000 : 0;
  }
}
