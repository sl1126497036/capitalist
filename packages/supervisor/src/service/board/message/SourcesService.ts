/**
 * 看板读取缓存：派单、工作进程与事件路径的短期缓存。监工循环不经过这里。
 */

import {resolve} from "node:path";


import {AttachmentsRules} from "../../../model/rules/AttachmentsRules";
import {ledger as ledgerLoc} from "../../../model/record/PathLayoutModel";
import {WorkersModel, WorkerRecord} from "../../../model/record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../../../model/record/DispatchReadsModel";


// 本文件的阈值。调整参数时只需修改此处。
export const LIMITS = Object.freeze({
  boardReadTtlMs: 800,
});


// 本模块的可变状态。模块外不可见。
const state = {
  dispatchesBoardCache: new Map<string, { at: number; rows: Dispatch[] }>(),
  workersBoardCache: new Map<string, { at: number; rows: WorkerRecord[] }>(),
};

export class SourcesService {
  private static instance: SourcesService | null = null;

  static of(): SourcesService {
    return (SourcesService.instance ??= new SourcesService());
  }

  readDispatchesBoard(root: string): Dispatch[] {
    const hit = state.dispatchesBoardCache.get(root);
    if (hit && Date.now() - hit.at < LIMITS.boardReadTtlMs) return hit.rows;
    const rows = DispatchReadsModel.of().readDispatches(root);
    state.dispatchesBoardCache.set(root, {at: Date.now(), rows});
    return rows;
  }

  listWorkersBoard(root: string): WorkerRecord[] {
    const hit = state.workersBoardCache.get(root);
    if (hit && Date.now() - hit.at < LIMITS.boardReadTtlMs) return hit.rows;
    const rows = WorkersModel.of().listWorkers(root);
    state.workersBoardCache.set(root, {at: Date.now(), rows});
    return rows;
  }

  eventsFile(root: string): string {
    return ledgerLoc.events(root);
  }

  atTs(s: unknown): number {
    const n = typeof s === "string" ? Date.parse(s) / 1000 : NaN;
    return Number.isFinite(n) ? n : 0;
  }

  // 附件路径只取本条记录保存时的 atts 与正文，不读其他记录或全局状态。
  attachmentsOf(r: { atts?: unknown; text?: unknown }): string[] {
    if (Array.isArray(r.atts)) {
      const own = r.atts.map((x) => String(x)).filter(Boolean);
      if (own.length) return [...new Set(own)];
    }
    return AttachmentsRules.of().attachmentsIn(String(r.text ?? ""));
  }

  dispatchModel(d: Dispatch | undefined): string {
    return d ? String((d as unknown as Record<string, unknown>).model ?? "") : "";
  }

  // 写操作后清空数据源缓存，下一次读取必须反映刚落盘的状态。
  clearSourceCache(): void {
    state.dispatchesBoardCache.clear();
    state.workersBoardCache.clear();
  }

  listTaskRoots(current: string): string[] {
    const out = new Set<string>([resolve(current)]);
    for (const part of (process.env.CAPITALIST_BOARD_ROOTS ?? "").split(/[;,]/)) {
      const v = part.trim();
      if (v) out.add(resolve(v));
    }
    return [...out];
  }
}
