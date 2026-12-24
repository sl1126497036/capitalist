/**
 * 暂停：`.capitalist/runtime/pause.json` 的唯一读写入口，以及暂停标记的批量处理。
 * 只处理单点操作——读取、写入、删除文件，给一批派单加标记或清除标记；“判定未结派单 → 写门闩 → 打标记”这类
 * 跨 `pause.json`、派单记录、事件记录的顺序在 `PauseService`。停止进程亦不在此处。
 */

import {existsSync, renameSync, unlinkSync} from "node:fs";
import {TextUtils} from "../../kernel/util/TextUtils";


import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {DispatchModel} from "./DispatchModel";
import {runtime} from "./PathLayoutModel";
import {LedgerModel} from "./LedgerModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {DISPATCH_STATUS} from "./DispatchStatusModel";
import {WORKER_STATUS, WorkersModel} from "./WorkersModel";
import {DispatchReadsModel, Dispatch, type PauseScope} from "./DispatchReadsModel";


// `.capitalist/runtime/pause.json` 的内容。
export interface PauseFile {
  at: string;
  reason: string;
  by?: string;
  /**
   * 排空式停止写的门闩：只阻止新派单，不冻结进行中的派单。
   *
   * 与用户暂停分开：用户暂停要停进程、给未结束的派单加标记；排空停止要等进行中运行完再退出，
   * 冻结相关派单就等于将“排空”变成“中断”。监工退出时一并清除门闩。
   */
  drain?: boolean;
}


// 暂停前所处的执行态。
export type PauseOrigin = NonNullable<Dispatch["paused_from"]>;


// 暂停标记覆盖的状态：还会变化，暂停时要一起冻结。
const PAUSABLE_STATUS: ReadonlySet<string> = new Set([
  DISPATCH_STATUS.open,
  DISPATCH_STATUS.claimed,
  DISPATCH_STATUS.reported,
  DISPATCH_STATUS.review,
]);


// 一次暂停覆盖到的派单数，按执行态分列，供日志与事件核对。
export interface PauseMarks {
  marked: number;
  origins: Record<PauseOrigin, number>;
}


// 恢复调度时保留已暂停的派单，附保留原因。
export interface KeptPaused {
  id: string;
  reason: string;
}


// 清除暂停标记的结果。
export interface ClearPauseMarks {
  cleared: number;
  kept: KeptPaused[];
}

export class PauseModel {
  private static instance: PauseModel | null = null;

  static of(): PauseModel {
    return (PauseModel.instance ??= new PauseModel());
  }

  // 暂停文件的绝对路径：`<root>/.capitalist/runtime/pause.json`。
  pausePath(root: string): string {
    return runtime.pause(root);
  }

  /**
   * 读暂停文件；缺失或损坏均视为未暂停，不因一次写入损坏而使状态无法恢复。
   *
   * @returns 归一化后的暂停记录；文件不存在、内容非对象或无法解析时返回 null。
   */
  readPause(root: string): PauseFile | null {
    const raw = JsonFileUtils.of().readJson<Partial<PauseFile> | null>(PauseModel.of().pausePath(root), null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return {
      at: String(raw.at ?? ""),
      reason: String(raw.reason ?? ""),
      ...(raw.by === undefined ? {} : {by: String(raw.by)}),
      ...(raw.drain === true ? {drain: true} : {}),
    };
  }

  /**
   * 推导一个派单在暂停前的执行态。
   *
   * `claimed` 是运行中；`reported` / `review` 在等裁决；`open` 且最近一个进程已经退出的是
   * 待重派；其余是排队。判定只看记录与进程记录，不接受调用方自报，避免两处规则。
   */
  pauseOriginOf(root: string, d: Dispatch): PauseOrigin {
    const st = String(d.status ?? "");
    if (st === DISPATCH_STATUS.claimed) return "running";
    if (st === DISPATCH_STATUS.reported || st === DISPATCH_STATUS.review) return "review";
    const w = d.worker ? WorkersModel.of().loadWorker(root, String(d.worker)) : null;
    if (
      w &&
      (w.status === WORKER_STATUS.exited || w.status === WORKER_STATUS.failed || w.status === WORKER_STATUS.done)
    )
      return "retry";
    return "queued";
  }

  /**
   * 给一行写暂停标记。
   *
   * `claimed` 必须退回 `open`：进程已经停止，保留 `claimed` 会在下一轮回收中被判定为
   * “无进程认领”并记一次失败，重试计数与退避均被带偏。原状态改由 `paused_from` 记住。
   */
  private markPausedRow(
    root: string,
    cur: Dispatch,
    at: string,
    by: string,
    reason: string,
    opts: {
      holdSlot?: boolean;
      reserveSlot?: boolean;
      scope?: PauseScope | undefined;
      note?: string | undefined;
    } = {},
  ): Dispatch {
    const origin = PauseModel.of().pauseOriginOf(root, cur);
    const next: Dispatch = {
      ...cur,
      paused_at: at,
      paused_by: by,
      paused_reason: reason,
      paused_scope: opts.scope ?? "all",
      paused_from: origin,
    };
    if (opts.reserveSlot === true || (opts.holdSlot && origin === "running")) next.slot_held = true;
    if (String(cur.status ?? "") === DISPATCH_STATUS.claimed) {
      next.status = DISPATCH_STATUS.open;
      next.note = opts.note ?? "调度暂停：进程已停止，恢复后继续执行";
    }
    return next;
  }

  /**
   * 暂停一批派单，一次写入磁盘。
   *
   * 三种暂停共用同一入口：单个任务传一个 id，批量传多个，暂停调度传 null（全部未结束的派单）。
   * 标记只冻结状态、不改队列位置：`claimed` 退回 `open` 后仍按派单建立顺序排队，恢复即按原序调度。
   *
   * 已带标记的派单保留原时刻与来源：重复暂停不该将“用户失去控制的那一刻”改成当前时刻。
   * 暂停之后被用户点名唤醒的派单跳过：`wake_at` 不早于 `since`，说明用户已单独解除。
   *
   * @param opts.only 只暂停指定派单；null 或默认表示全部未结派单。
   * @param opts.holdSlot 是否给正在运行的派单保留并发名额。单任务/批量暂停要留，恢复时不必再排队；
   *   调度暂停不留——整轮调度已被门闩挡住，保留名额只会让单独唤醒的派单无法启动。
   * @param opts.since 本次暂停写入文件的时刻，只用于判断谁在暂停之后被唤醒。
   * @param opts.scope 标记来源。默认按调度暂停处理：调用方不指定时，标记随门闩一起解除。
   */
  pauseLiveDispatches(
    root: string,
    by: string,
    reason: string,
    opts: {
      since?: string | undefined;
      only?: readonly string[] | null;
      holdSlot?: boolean;
      reserveSlot?: boolean;
      scope?: PauseScope | undefined;
      note?: string | undefined;
    } = {},
  ): PauseMarks {
    const at = new Date().toISOString();
    const only = opts.only ? new Set(opts.only) : null;
    const holdSlot = opts.holdSlot === true;
    const reserveSlot = opts.reserveSlot === true;
    const scope = opts.scope ?? "all";
    const origins: Record<PauseOrigin, number> = {running: 0, retry: 0, queued: 0, review: 0};
    let marked = 0;
    DispatchModel.of().mutateRows(root, (rows) => {
      for (let i = 0; i < rows.length; i += 1) {
        const cur = rows[i] as Dispatch;
        if (only && !only.has(String(cur.id))) continue;
        if (!PAUSABLE_STATUS.has(String(cur.status ?? "")) || DispatchReadsModel.of().dispatchPaused(cur)) continue;
        // 同毫秒按“暂停之后唤醒”处理：wakeDispatch 只在已暂停的派单上调用，后者必然在后。
        if (opts.since && String(cur.wake_at ?? "") >= opts.since) continue;
        const next = PauseModel.of().markPausedRow(root, cur, at, by, reason, {
          holdSlot,
          reserveSlot,
          scope,
          ...(opts.note ? {note: opts.note} : {}),
        });
        rows[i] = next;
        origins[next.paused_from ?? "queued"] += 1;
        marked += 1;
      }
      return marked > 0 ? rows : null;
    });
    return {marked, origins};
  }

  /**
   * 暂停期间新建的派单：写入磁盘时即带暂停标记。暂停只停止执行，指令照常建立派单，相关派单等恢复后才运行。
   * @returns 打上标记后的记录；无暂停文件、派单不存在或已处于暂停态时返回 null。
   */
  pauseOnCreate(root: string, id: string): Dispatch | null {
    const rec = PauseModel.of().readPause(root);
    if (!rec) return null;
    let marked: Dispatch | null = null;
    DispatchModel.of().mutateRow(root, id, (cur) => {
      if (DispatchReadsModel.of().dispatchPaused(cur)) return null;
      if (!PAUSABLE_STATUS.has(String(cur.status ?? ""))) return null;
      const next = PauseModel.of().markPausedRow(
        root,
        cur,
        new Date().toISOString(),
        String(rec.by ?? "supervisor"),
        String(rec.reason || "调度暂停"),
      );
      marked = next;
      return next;
    });
    return marked;
  }

  /**
   * 清除派单上的暂停标记，一次写入磁盘。
   *
   * 覆盖终态派单：取消、关闭时不保证清过标记，残留会让“已取消”看起来仍在暂停。
   * 唯一例外是进程仍未退出的运行中派单：此时将其放回调度会与残留进程并行运行，保留标记并写明原因，
   * 由用户先中断进程再恢复。
   *
   * @param opts.onlyGate 只清除调度暂停留下的标记。恢复调度、门闩被手工删除后的兜底清理沿用该路径：
   *   用户暂停、按问题挂起与等用户决策各有解除入口，不能随门闩一起消失。
   */
  clearPauseMarks(root: string, opts: { onlyGate?: boolean } = {}): ClearPauseMarks {
    const onlyGate = opts.onlyGate === true;
    const kept: KeptPaused[] = [];
    let cleared = 0;
    DispatchModel.of().mutateRows(root, (rows) => {
      let changed = false;
      for (let i = 0; i < rows.length; i += 1) {
        const cur = rows[i] as Dispatch;
        if (!DispatchReadsModel.of().dispatchPaused(cur)) continue;
        if (onlyGate && !PauseModel.of().gateMark(cur)) {
          kept.push({id: cur.id, reason: PauseModel.of().ownPauseReason(cur)});
          continue;
        }
        const block = PauseModel.of().keepPausedReason(root, cur);
        if (block) {
          kept.push({id: cur.id, reason: block});
          if (cur.paused_reason !== block) {
            rows[i] = {...cur, paused_reason: block};
            changed = true;
          }
          continue;
        }
        const next: Dispatch = {...cur};
        // 等确认的单：暂停期间计时冻结，恢复时将暂停时长补回去，否则恢复后会被判为超时。
        if (next.paused_from === DISPATCH_STATUS.review && next.review_until) {
          const pausedMs = Date.now() - Date.parse(String(next.paused_at ?? ""));
          const until = Date.parse(String(next.review_until));
          if (Number.isFinite(pausedMs) && Number.isFinite(until)) {
            next.review_until = new Date(until + Math.max(0, pausedMs)).toISOString();
          }
        }
        delete next.paused_at;
        delete next.paused_by;
        delete next.paused_reason;
        delete next.paused_scope;
        delete next.paused_from;
        delete next.slot_held;
        rows[i] = next;
        cleared += 1;
        changed = true;
      }
      return changed ? rows : null;
    });
    return {cleared, kept};
  }

  // 标记是否由调度暂停写下。旧记录没有来源字段，按调度暂停处理，保持升级前的清理行为。
  private gateMark(d: Dispatch): boolean {
    return (d.paused_scope ?? "all") === "all";
  }

  // 保留标记的原因：写明是谁的意图，用户据此知道该去哪里解除。
  private ownPauseReason(d: Dispatch): string {
    if (d.paused_scope === "ask") return "按问题挂起，答复送达后自动恢复";
    if (d.paused_scope === "guard") return "该权限申请等待用户裁决，裁决后自动恢复";
    if (d.paused_scope === "user") return "等用户决策，答复送达后唤醒";
    return "用户暂停，需由本人恢复";
  }

  // 保留暂停的原因；空串表示可以恢复。
  private keepPausedReason(root: string, d: Dispatch): string {
    if (d.paused_from !== "running") return "";
    const w = d.worker ? WorkersModel.of().loadWorker(root, String(d.worker)) : null;
    // 进程记录为 exited 但 pid 仍活是终止未确认的残留，同样不能放回调度。
    if (w && w.pid > 0 && ProcessStore.of().pidAlive(w.pid)) return "进程未退出，先中断再恢复";
    return "";
  }

  // 是否存在未结派单。启动接管的判据：有派单才接管暂停，新任务根不在启动时就落 paused。
  hasUnfinishedDispatches(root: string): boolean {
    return DispatchReadsModel.of().readDispatches(root).some((d) => PAUSABLE_STATUS.has(String(d.status ?? "")));
  }

  /**
   * 只写暂停文件，不给派单加标记。
   *
   * 用于排空式停止：要停掉新派单，但进行中任务继续运行完再退出。与 {@link pauseAll} 的区别
   * 是后者连进行中一起冻结。写入入口仍只有本模块一处。
   */
  setPauseGate(
    root: string,
    by: string,
    reason: string,
    drain = false,
  ): { at: string; reason: string; drain: boolean } {
    const at = new Date().toISOString();
    const text = reason || "未填写原因";
    JsonFileUtils.of().writeJson(PauseModel.of().pausePath(root), {
      at,
      reason: text,
      by, ...(drain ? {drain: true} : {})
    });
    LedgerModel.of().recordEvent(root, "pause_set", {reason: text, by, ...(drain ? {drain: true} : {})});
    return {at, reason: text, drain};
  }

  /**
   * 删除暂停文件。删除失败先重试，再回退到改名：Windows 上文件被 hook 或轮询短暂持有时
   * unlink 返回 EPERM/EBUSY，同卷 rename 通常可用，改名后读取方即视为已解除。
   */
  removePauseFile(root: string): { ok: boolean; error?: string } {
    const p = PauseModel.of().pausePath(root);
    let lastErr: unknown = null;
    for (let i = 0; i < 6; i += 1) {
      try {
        // 直接删除不经过 writeJson，需同时清除读缓存，否则 300ms 内仍读到“暂停中”。
        if (!existsSync(p)) {
          JsonFileUtils.of().forgetJson(p);
          return {ok: true};
        }
        unlinkSync(p);
        JsonFileUtils.of().forgetJson(p);
        return {ok: true};
      } catch (e) {
        lastErr = e;
        try {
          const stale = `${p}.${Date.now()}.stale`;
          renameSync(p, stale);
          try {
            unlinkSync(stale);
          } catch {
            // 改名成功即已解除；残留的 `.stale` 不影响判定，留待下次清理。
          }
          JsonFileUtils.of().forgetJson(p);
          return {ok: true};
        } catch {
          // 改名失败时继续重试。
        }
      }
    }
    return {ok: false, error: TextUtils.errText(lastErr)};
  }

  /**
   * 全局暂停期间，用户是否已显式放行该派单。
   *
   * 唤醒会清除暂停字段并写入 `wake_at`。该时间不早于当前门闩时，调度器只允许这一条继续启动；
   * 新一轮全局暂停会写入更晚的 `pause.at`，旧放行自动失效。
   */
  releasedForGate(d: Dispatch, gateAt?: string | null): boolean {
    if (!gateAt || d.paused_at) return false;
    return Boolean(d.wake_at && d.wake_at >= gateAt);
  }
}
