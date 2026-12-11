/**
 * 任务树重构期的临时冻结标记：`.capitalist/runtime/restructure.json` 的唯一读写入口。
 * 只阻止“启动新进程”一件事，不改派单标记、不改界面暂停开关——与 `pause.json` 的区别见 `readFreeze`。
 */

import {existsSync, rmSync} from "node:fs";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {runtime} from "./PathLayoutModel";

// 冻结时仍在运行、已退回队列的进程。
export interface FrozenWorker {
  id: string;
  pid: number;
  dispatch: string;
  status: string;
}

// 冻结标记的内容。
export interface FreezeRecord {
  at: string;
  by: string;
  reason: string;
  // 到期后自动失效，避免崩溃后永久冻结。
  expires_at: string;
  workers: FrozenWorker[];
  // 已退回 `open` 的派单 id。
  requeued: string[];
}

// 本文件的阈值。调参只改本处。
const LIMITS = Object.freeze({
  // 冻结的最长持续时间。重构本身是秒级操作，留足余量即可。
  freezeTtlMs: 10 * 60 * 1000,
});

export class FreezeModel {
  private static instance: FreezeModel | null = null;

  static of(): FreezeModel {
    return (FreezeModel.instance ??= new FreezeModel());
  }

  freezePath(root: string): string {
    return runtime.restructure(root);
  }

  /**
   * 读冻结标记。缺失、损坏或已过期均返回 `null`。不能复用暂停：暂停是用户意图，会改派单标记 `paused_*` 并让界面显示
   * 「暂停中」；冻结是重构的中间态，不改任何派单、不改界面开关，只持续一次重构操作。暂停期间不结算，冻结期间仍允许
   * 回收已退出进程与消费上报。过期时间不是可选项：重构进程崩溃会将标记留在磁盘上，未设过期时间则永久停止派单；
   * 过期后按「未冻结」处理，下次重构直接覆盖写入。
   */
  readFreeze(root: string): FreezeRecord | null {
    const raw = JsonFileUtils.of().readJson<Partial<FreezeRecord> | null>(this.freezePath(root), null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

    const at = String(raw.at ?? "").trim();
    if (!at) return null;
    const expiresAt = String(raw.expires_at ?? "").trim() || new Date(Date.parse(at) + LIMITS.freezeTtlMs).toISOString();
    const expires = Date.parse(expiresAt);
    if (!Number.isFinite(expires) || Date.now() >= expires) return null;

    const workers = Array.isArray(raw.workers)
      ? raw.workers
        .map((w) => ({
          id: String((w as FrozenWorker)?.id ?? ""),
          pid: Number((w as FrozenWorker)?.pid ?? 0),
          dispatch: String((w as FrozenWorker)?.dispatch ?? ""),
          status: String((w as FrozenWorker)?.status ?? ""),
        }))
        .filter((w) => w.id)
      : [];
    const requeued = Array.isArray(raw.requeued) ? raw.requeued.map((x) => String(x ?? "")).filter(Boolean) : [];

    return {
      at,
      by: String(raw.by ?? ""),
      reason: String(raw.reason ?? ""),
      expires_at: expiresAt,
      workers,
      requeued,
    };
  }

  // 当前是否处于重构冻结期。调度层每轮读一次。
  isFrozen(root: string): boolean {
    return this.readFreeze(root) !== null;
  }

  // 写冻结标记。必须先写标记再停进程：顺序颠倒会短暂出现“进程已停、调度仍可启动新进程”的状态。
  writeFreeze(root: string, rec: Omit<FreezeRecord, "expires_at"> & { expires_at?: string }): FreezeRecord {
    const expiresAt = rec.expires_at ?? new Date(Date.parse(rec.at) + LIMITS.freezeTtlMs).toISOString();
    const next: FreezeRecord = {...rec, expires_at: expiresAt};
    JsonFileUtils.of().writeJson(this.freezePath(root), next);
    return next;
  }

  // 删除冻结标记。文件本就不存在也视为成功。
  clearFreeze(root: string): void {
    const p = this.freezePath(root);
    try {
      if (existsSync(p)) rmSync(p, {force: true});
    } catch {
      // 删除失败时标记仍在；过期后会自动失效，下一次重构覆盖写入。
    }
    JsonFileUtils.of().forgetJson(p);
  }
}

{
  LIMITS
}
;
