import {LIMITS, WorkerLogCursor} from "./MessageLogsService";
import {closeSync, existsSync, openSync, readSync, statSync} from "node:fs";
import {FsCacheUtils} from "../../../kernel/util/FsCacheUtils";
import {TailUtils} from "../../../kernel/util/TailUtils";
import {WorkerLogService, type WorkerLogParts} from "../../worker/WorkerLogService";

const state = {
  workerEventsCache: new Map<string, WorkerLogCursor>(),
  logTailCache: new Map<string, { key: string; lines: string[] }>(),
  tailRowsCache: new Map<string, { key: string; rows: Array<Record<string, unknown>> }>(),
};

export class LogChunkService {
  private static instance: LogChunkService | null = null;

  static of(): LogChunkService {
    return (LogChunkService.instance ??= new LogChunkService());
  }

  meaningfulLines(rawLines: readonly string[], stream?: boolean): string[] {
    return WorkerLogService.of().parseWorkerLog(rawLines, stream === undefined ? {} : {stream}).text;
  }

  logIdleSec(file: string): number {
    const st = FsCacheUtils.of().statCached(file);
    return st ? Math.max(0, (Date.now() - st.mtimeMs) / 1000) : Number.POSITIVE_INFINITY;
  }

  isStackLine(line: string): boolean {
    return /^\s+at\s+\S/.test(line) || /^at\s+\S+.*\(/.test(line);
  }

  startsChunk(line: string): boolean {
    return (
      /^\d{2}:\d{2}(:\d{2})?\b/.test(line) ||
      /^\[launch/.test(line) ||
      /^\[silent\]/.test(line) ||
      /^\[thinking\]/.test(line) ||
      /^[$>]\s/.test(line) ||
      /^▸\s/.test(line)
    );
  }

  chunkWorkerLines(lines: string[]): string[][] {
    const out: string[][] = [];
    let cur: string[] = [];
    let stack = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const nextIsStack = i + 1 < lines.length && LogChunkService.of().isStackLine(lines[i + 1] ?? "");
      if (cur.length > 0 && !LogChunkService.of().isStackLine(line) && LogChunkService.of().startsChunk(line)) {
        out.push(cur);
        cur = [];
        stack = 0;
      }
      cur.push(line);
      if (LogChunkService.of().isStackLine(line)) stack += 1;
      const limit = Math.max(LIMITS.chunkFallback, stack);
      if (!LogChunkService.of().isStackLine(line) && !nextIsStack && cur.length >= limit) {
        out.push(cur);
        cur = [];
        stack = 0;
      }
    }
    if (cur.length > 0) out.push(cur);
    return out;
  }
}
