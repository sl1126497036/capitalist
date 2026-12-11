/** 会话的本地状态：已读水位、清理标记与状态判读。会话列表、消息流和命令三处共用，不依赖看板上层模块。 */

import {JsonFileUtils} from "../../../kernel/util/JsonFileUtils";
import {board as boardLoc} from "../../../model/record/PathLayoutModel";


const state = {
  // 已读水位（epoch 秒），按会话 id 保存。进程重启后从盘上恢复，已读会话不会重新变成未读。
  threadSeen: new Map<string, number>(),
  threadSeenLoadedFor: "",
};


export interface ClearedMark {
  at: string;
  dispatch: string;
}


export const ABNORMAL_THREAD_STATUS = new Set(["failed", "missing", "orphan", "gone"]);

export class ThreadStateService {
  private static instance: ThreadStateService | null = null;

  static of(): ThreadStateService {
    return (ThreadStateService.instance ??= new ThreadStateService());
  }

  threadSeenPath(root: string): string {
    return boardLoc.seen(root);
  }

  // 同一任务根只从盘上读一次。
  loadThreadSeen(root: string): void {
    if (state.threadSeenLoadedFor === root) return;
    state.threadSeenLoadedFor = root;
    const disk = JsonFileUtils.of().readJson<Record<string, number>>(ThreadStateService.of().threadSeenPath(root), {});
    for (const [k, v] of Object.entries(disk ?? {})) {
      const n = Number(v);
      if (k && Number.isFinite(n) && n > 0 && !state.threadSeen.has(k)) state.threadSeen.set(k, n);
    }
  }

  saveThreadSeen(root: string): void {
    const out: Record<string, number> = {};
    for (const [k, v] of state.threadSeen) out[k] = v;
    JsonFileUtils.of().writeJson(ThreadStateService.of().threadSeenPath(root), out);
  }

  // 无记录时返回 0。
  threadSeenAt(root: string, id: string): number {
    ThreadStateService.of().loadThreadSeen(root);
    return state.threadSeen.get(id) ?? 0;
  }

  // 水位只前进，不回退。
  markThreadSeen(root: string, id: string): void {
    ThreadStateService.of().loadThreadSeen(root);
    state.threadSeen.set(id, Date.now() / 1000);
    ThreadStateService.of().saveThreadSeen(root);
  }

  /**
   * 解析会话键的前段：分片名、派生链尾号（`x` 加尾号）或 `main`。
   *
   * 历史键形如“阶段/分片”，只取后段。`shardNames` 是当前在册的分片名，用来区分
   * `x` 开头的分片名与派生链尾号。
   */
  parseThreadKey(
    threadId: string,
    shard = "",
    shardNames: readonly string[] = [],
  ): { shard: string; lineageTail: string } {
    const rawKey = String(threadId ?? "").trim().toLowerCase();
    let s = String(shard ?? "").trim().toLowerCase();
    if (!s && rawKey.startsWith("shard:")) s = rawKey.slice(6);
    const tail = rawKey.includes("/") ? String(rawKey.split("/").pop() ?? "").trim() : rawKey;
    if (s || !tail || tail === "main") return {shard: s, lineageTail: ""};
    if (/^x[0-9a-z]{3,}$/.test(tail) && !shardNames.some((n) => String(n).trim().toLowerCase() === tail)) {
      return {shard: "", lineageTail: tail.slice(1)};
    }
    return {shard: tail, lineageTail: ""};
  }

  clearedMarksPath(root: string): string {
    return boardLoc.cleared(root);
  }

  readClearedMarks(root: string): Record<string, ClearedMark> {
    return JsonFileUtils.of().readJson<Record<string, ClearedMark>>(ThreadStateService.of().clearedMarksPath(root), {});
  }

  markThreadCleared(root: string, key: string, dispatch: string): void {
    const marks = ThreadStateService.of().readClearedMarks(root);
    marks[key] = {at: new Date().toISOString(), dispatch: dispatch || ""};
    JsonFileUtils.of().writeJson(ThreadStateService.of().clearedMarksPath(root), marks);
  }

  threadStatusTerminal(status: string): boolean {
    return status === "done" || status === "exited" || status === "finished" || status === "canceled";
  }

  threadStatusAbnormal(status: string): boolean {
    return ABNORMAL_THREAD_STATUS.has(status);
  }
}
