/**
 * 积分记录：账号级已用积分的增量按时间窗分摊给当时活跃的工作进程。
 * 无快照时 `credit` 为 null，界面回退到 token；已用积分减小不分摊负数，仅更新基线。
 * 仅写 `.capitalist/ledger/credits.json`，读写失败静默降级。
 */

import {statSync} from "node:fs";


import {WorkersModel} from "../../model/record/WorkersModel";
import {FsCacheUtils} from "../../kernel/util/FsCacheUtils";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {ledger as ledgerLoc} from "../../model/record/PathLayoutModel";


// 本文件的阈值。调参仅在此处修改。
const LIMITS = Object.freeze({
  /**
   * 归因窗口的最大跨度。相邻两次快照间隔可能很长（面板未打开时不读取余额），
   * 将下界收窄到最大跨度以内，避免将数小时前运行过的进程计入本次窗口。
   */
  maxSpanMs: 10 * 60_000,
});


// 本模块的可变状态。模块外不可见。
const state = {
  /**
   * 进程内缓存，按 mtime/size 判失效。看板高频轮询，避免逐次读取磁盘；
   * 外部写入导致 mtime 变化后，下一轮读到新值。
   */
  cache: new Map<string, { mtimeMs: number; size: number; file: CreditFile }>(),
};


interface CreditFile {
  at: string;
  // 上一次快照的账号级已用积分；null = 尚未读取到真实数值
  last_used: number | null;
  // 上一次快照时刻（ISO）
  last_at: string;
  // 单位（依据计费接口，通常为“积分”）
  unit: string;
  // 上一次数值所属账号 uid；换账号后基线不可沿用
  uid?: string;
  // 按工作进程 id 累计的积分消耗
  by_worker: Record<string, number>;
}


const EMPTY: CreditFile = {at: "", last_used: null, last_at: "", unit: "", by_worker: {}};


// 非工作进程消耗的独立桶：无活跃进程期间的账号增量（宿主内对话、监工自身调用等）。
export const CAPITALIST_BUCKET = "capitalist";

export class CreditLedgerService {
  private static instance: CreditLedgerService | null = null;

  static of(): CreditLedgerService {
    return (CreditLedgerService.instance ??= new CreditLedgerService());
  }

  creditLedgerPath(root: string): string {
    return ledgerLoc.credits(root);
  }

  /**
   * 数值字段解析。空值返回 null：`Number(null)` 与 `Number("")` 均为 0，
   * 直接转换会将“无基线”解读为“基线为 0”，使首次真实数值整体计为一笔增量。
   */
  private numOrNull(v: unknown): number | null {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  private load(root: string): CreditFile {
    const p = CreditLedgerService.of().creditLedgerPath(root);
    // 一次请求里这条会被查询十几次；缓存 stat 后仅读取一次磁盘。
    const st = FsCacheUtils.of().statCached(p);
    const hit = st ? state.cache.get(root) : undefined;
    if (st && hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.file;
    if (!st) {
      state.cache.delete(root);
      return {...EMPTY, by_worker: {}};
    }
    const raw = JsonFileUtils.of().readJson<CreditFile>(p, EMPTY);
    const file: CreditFile =
      raw && typeof raw === "object"
        ? {
          at: String(raw.at ?? ""),
          last_used: CreditLedgerService.of().numOrNull(raw.last_used),
          last_at: String(raw.last_at ?? ""),
          unit: String(raw.unit ?? ""),
          uid: typeof raw.uid === "string" ? raw.uid : "",
          by_worker:
            raw.by_worker && typeof raw.by_worker === "object"
              ? Object.fromEntries(
                Object.entries(raw.by_worker)
                  .map(([k, v]) => [String(k), Number(v)])
                  .filter(([, v]) => Number.isFinite(v) && (v as number) > 0),
              )
              : {},
        }
        : {...EMPTY, by_worker: {}};
    state.cache.set(root, {mtimeMs: st.mtimeMs, size: st.size, file});
    return file;
  }

  private persist(root: string, file: CreditFile): void {
    try {
      JsonFileUtils.of().writeJson(CreditLedgerService.of().creditLedgerPath(root), file);
      const st = statSync(CreditLedgerService.of().creditLedgerPath(root));
      state.cache.set(root, {mtimeMs: st.mtimeMs, size: st.size, file});
    } catch {
      // 写入失败按未记快照处理；积分分摊是辅助数值，不阻断调度。
    }
  }

  // 分摊精度：积分保留两位小数，多保留两位吸收均摊余数。
  private round4(n: number): number {
    return Math.round(n * 10000) / 10000;
  }

  /**
   * 工作进程最后一次有动作的时刻：心跳时间与日志最后写入时间取较晚者。
   * 日志是宿主输出的文件，仅在产生内容时才变化，可作为“这段时间确有消耗”的判据。
   */
  private lastActivityMs(w: ReturnType<WorkersModel["listWorkers"]>[number]): number {
    let ms = Date.parse(String(w.heartbeat_at ?? ""));
    if (!Number.isFinite(ms)) ms = 0;
    if (w.log) {
      try {
        const m = statSync(w.log).mtimeMs;
        if (m > ms) ms = m;
      } catch {
        // 日志已删除时仅按心跳判断。
      }
    }
    return ms;
  }

  /**
   * 记录账号级已用积分快照，并将相邻快照的增量分摊给活跃工作进程。
   * 由 balance.ts 在真实数值后调用；`used` 为 null 时仅记录单位、不改动基线。
   */
  noteCreditUsed(root: string, used: number | null, unit: string, uid = ""): void {
    const file = CreditLedgerService.of().load(root);
    const now = new Date().toISOString();
    if (unit) file.unit = unit;
    if (used === null || !Number.isFinite(used)) {
      file.at = now;
      CreditLedgerService.of().persist(root, file);
      return;
    }
    /*
     * 换账号（或旧记录未记录账号）时旧基线不可沿用：旧基线为另一个账号的累计已用，
     * 与本次数值相减会得出一笔与任何进程都无关的增量。仅重置基线，不分摊。
     */
    const accountSwitch = uid !== "" && file.uid !== uid;
    if (uid) file.uid = uid;
    if (accountSwitch) {
      file.last_used = used;
      file.last_at = now;
      file.at = now;
      CreditLedgerService.of().persist(root, file);
      return;
    }
    const last = file.last_used;
    const prevAt = file.last_at;
    /*
     * 数值变小时分两种处理：下降一半以上视为额度耗尽的不可靠数值，保留基线；
     * 小幅回退视为套餐重置，按新基线重建，不分摊负数。
     */
    if (last !== null && used < last) {
      file.at = now;
      if (last > 0 && used < last * 0.5) {
        CreditLedgerService.of().persist(root, file);
        return;
      }
      file.last_used = used;
      file.last_at = now;
      CreditLedgerService.of().persist(root, file);
      return;
    }
    file.last_used = used;
    file.last_at = now;
    file.at = now;
    if (last === null || used === last) {
      // 首次快照仅建立基线；与上次持平则无增量可分摊。
      CreditLedgerService.of().persist(root, file);
      return;
    }
    const delta = used - last;
    /*
     * 归因窗口取 [上次快照时刻, 本次数值时刻]，下界再收窄到 MAX_SPAN_MS 以内。
     * 无上次快照时刻时无法确定增量属于哪一段时间，仅建立基线，不分摊历史累计。
     */
    const from = Date.parse(prevAt);
    if (!Number.isFinite(from)) {
      CreditLedgerService.of().persist(root, file);
      return;
    }
    const windowFrom = Math.max(from, Date.now() - LIMITS.maxSpanMs);
    let workers: ReturnType<WorkersModel["listWorkers"]> = [];
    try {
      workers = WorkersModel.of().listWorkers(root);
    } catch {
      return;
    }
    /*
     * 活跃判据取“窗口内有过动作”，不查看进程状态：监工停止或判定失败延迟时，
     * 记录会长期停留在 running，仅按状态判断会将此后的账号增量持续记给该进程。
     */
    const active = workers.filter((w) => CreditLedgerService.of().lastActivityMs(w) >= windowFrom);
    if (active.length === 0) {
      // 账号级数值含同账号其他调用；无活跃工作进程时记入独立桶，不计入已停止的派单。
      file.by_worker[CAPITALIST_BUCKET] = CreditLedgerService.of().round4((file.by_worker[CAPITALIST_BUCKET] ?? 0) + delta);
      CreditLedgerService.of().persist(root, file);
      return;
    }
    const share = CreditLedgerService.of().round4(delta / active.length);
    for (const w of active) file.by_worker[w.id] = CreditLedgerService.of().round4((file.by_worker[w.id] ?? 0) + share);
    CreditLedgerService.of().persist(root, file);
  }

  // 一个工作进程的累计积分；无分摊记录时为 null，界面回退到 token。
  creditOfWorker(root: string, workerId: string): number | null {
    if (!root || !workerId) return null;
    const v = CreditLedgerService.of().load(root).by_worker[workerId];
    return Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null;
  }

  // 非工作进程消耗独立桶的累计积分；无记录时为 null。
  creditOfSupervisor(root: string): number | null {
    return CreditLedgerService.of().creditOfWorker(root, CAPITALIST_BUCKET);
  }

  // 积分单位，取自计费接口；无快照时为空串。
  creditUnit(root: string): string {
    return root ? CreditLedgerService.of().load(root).unit : "";
  }

  // 一组工作进程的积分合计；均无数值时为 null。
  creditOfWorkers(root: string, workerIds: readonly string[]): number | null {
    if (!root) return null;
    const file = CreditLedgerService.of().load(root);
    let sum = 0;
    let hit = 0;
    for (const id of workerIds) {
      const v = file.by_worker[id];
      if (Number.isFinite(Number(v)) && Number(v) > 0) {
        sum += Number(v);
        hit++;
      }
    }
    return hit > 0 ? sum : null;
  }

  // 测试用：清除磁盘上与内存中的分摊记录。
  __resetCreditLedger(): void {
    state.cache.clear();
  }
}
