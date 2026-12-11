/**
 * 接管文件（`.capitalist/meta/takeover.json`）的读写与接管态查询。
 * 接管只改监工行为——该片不再自动重派、不再自动验收，不终止任何进程。
 * 接管、交还、结束、置顶这些“改文件或改派单 + 记事件”的顺序由 `TakeoverService` 负责。
 */

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {meta as metaLoc} from "../record/PathLayoutModel";
import {WorkersModel, WorkerRecord} from "../record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../record/DispatchReadsModel";
import {DISPATCH_STATUS} from "../record/DispatchStatusModel";


/**
 * 接管文件结构。
 *
 * 一个任务根可以同时有多片被接管，所以 `items` 是数组；整个文件仍是一个对象，便于
 * 其他读取方（brief / 手工排查）直接读取 root 与更新时间。早期版本将根对象直接写成数组，
 * {@link readTakeover} 仍兼容旧数组形状，读入后归一化。
 */
export interface TakeoverItem {
  // null = 整个任务根（所有分片）
  shard: string | null;
  at: string;
  reason: string;
  by: string;
  active: boolean;
  released_at: string | null;
}


// 接管文件内容。
export interface TakeoverFile {
  root: string;
  updated_at: string;
  items: TakeoverItem[];
}


// 当前生效的接管范围。`all` 为真表示整个任务根被接管。
export interface TakeoverView {
  all: boolean;
  shards: string[];
  reason: string;
  at: string;
}

export class TakeoverModel {
  private static instance: TakeoverModel | null = null;

  static of(): TakeoverModel {
    return (TakeoverModel.instance ??= new TakeoverModel());
  }

  // 接管文件的绝对路径：`<root>/.capitalist/meta/takeover.json`。
  takeoverPath(root: string): string {
    return metaLoc.takeover(root);
  }

  private normalizeItems(raw: unknown): TakeoverItem[] {
    if (!raw || typeof raw !== "object") return [];
    // 兼容旧形状：整份文件是数组（早期看板写入），或整体为单条记录（早期 CLI 写入）。
    const rows: unknown[] = Array.isArray(raw)
      ? raw
      : Array.isArray((raw as { items?: unknown }).items)
        ? ((raw as { items: unknown[] }).items ?? [])
        : [raw];
    const out: TakeoverItem[] = [];
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const o = r as Record<string, unknown>;
      const shard = typeof o.shard === "string" && o.shard ? o.shard : null;
      const at = String(o.at ?? "");
      if (!at && o.active !== true) continue;
      out.push({
        shard,
        at,
        reason: String(o.reason ?? ""),
        by: String(o.by ?? "user"),
        active: o.active === true,
        released_at: typeof o.released_at === "string" ? o.released_at : null,
      });
    }
    return out;
  }

  /**
   * 读接管文件。
   *
   * @returns 接管文件内容。文件缺失或内容损坏时 `items` 为空数组。
   */
  readTakeover(root: string): TakeoverFile {
    const raw = JsonFileUtils.of().readJson<unknown>(TakeoverModel.of().takeoverPath(root), null);
    return {
      root,
      updated_at:
        raw && typeof raw === "object" && !Array.isArray(raw) ? String((raw as {
          updated_at?: unknown
        }).updated_at ?? "") : "",
      items: TakeoverModel.of().normalizeItems(raw),
    };
  }

  writeTakeover(root: string, items: TakeoverItem[]): void {
    JsonFileUtils.of().writeJson(TakeoverModel.of().takeoverPath(root), {
      root,
      updated_at: new Date().toISOString(),
      items
    });
  }

  /**
   * 当前生效的接管范围。
   *
   * @returns 接管视图。无生效接管时 `all` 为 false、`shards` 为空数组。
   */
  activeTakeover(root: string): TakeoverView {
    const items = TakeoverModel.of().readTakeover(root).items.filter((i) => i.active);
    const all = items.find((i) => i.shard === null);
    const shards = items.filter((i) => i.shard !== null).map((i) => String(i.shard));
    return {
      all: Boolean(all),
      shards,
      reason: (all ?? items[0])?.reason ?? "",
      at: (all ?? items[0])?.at ?? "",
    };
  }

  /**
   * 该片是否被接管。传空分片时只看“整根接管”。
   */
  isHeld(root: string, shard?: string | null): boolean {
    const v = TakeoverModel.of().activeTakeover(root);
    if (v.all) return true;
    return Boolean(shard) && v.shards.includes(String(shard));
  }

  // 按分片定位时认可的状态：正在运行、等待裁决，或刚失败待重派。不含 reported（等裁决的派单已由 id 定位）。
  private isShardLocatableStatus(status: string): boolean {
    return (
      status === DISPATCH_STATUS.open ||
      status === DISPATCH_STATUS.claimed ||
      status === DISPATCH_STATUS.review ||
      status === DISPATCH_STATUS.failed
    );
  }

  /**
   * 查找一个「仍开放」的派单：结束只对无结论的派单有意义。目标三种写法按顺序尝试——派单号（`2-2`）、
   * 进程号（`2-P1`，取其持有的派单）、分片名或会话 id（`shard:xxx`，取该片最近一个仍开放的派单）。
   * 第三种是看板排队行的 id：排队中的派单无 worker，界面只能依靠分片定位。
   */
  openDispatchOf(
    root: string,
    target: string,
  ): { d: Dispatch; worker: WorkerRecord | null } | null {
    const rows = DispatchReadsModel.of().readDispatches(root);
    const byId = rows.find((d) => d.id === target);
    if (byId) return {d: byId, worker: byId.worker ? WorkersModel.of().loadWorker(root, byId.worker) : null};

    const w = WorkersModel.of().loadWorker(root, target);
    if (w && w.dispatch) {
      const d = rows.find((x) => x.id === w.dispatch);
      if (d) return {d, worker: w};
    }

    const shard = target.startsWith("shard:") ? target.slice(6) : target;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const d = rows[i];
      if (!d || (d.shard ?? "") !== shard) continue;
      if (!TakeoverModel.of().isShardLocatableStatus(String(d.status ?? ""))) continue;
      return {d, worker: d.worker ? WorkersModel.of().loadWorker(root, d.worker) : null};
    }
    return null;
  }
}
