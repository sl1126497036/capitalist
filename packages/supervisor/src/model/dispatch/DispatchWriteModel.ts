/**
 * 派单状态的唯一写入口：负责定义状态迁移、前置条件及需清除的字段，存储原语在
 * `model/record/DispatchModel.ts`（整表写仅由该文件执行，守卫规则 15）。
 * 写行为的编排（如评审到点结束后同步任务池）在 Service，本模块只写派单行及其投影。
 */

import {AttachmentsRules} from "../rules/AttachmentsRules";
import {ACTOR, DISPATCH_STATUS, DispatchStatusModel} from "../record/DispatchStatusModel";
import {LedgerModel} from "../record/LedgerModel";
import {TasksModel} from "../record/TasksModel";
import {type WriteResult, DispatchModel} from "../record/DispatchModel";
import {DispatchReadsModel, type Dispatch} from "../record/DispatchReadsModel";
import {ReopenRules, type ReopenGrant, type ReopenRefusal} from "../../domain/dispatch/ReopenRules";


// 唤醒结果：`from` 为唤醒前状态，`to` 为唤醒后状态。
export interface WakeResult {
  id: string;
  from: string;
  to: string;
}

// 原地重新排队的结果：失败原因分开，调用方据此重试或说明。
export type RequeueResult =
  | {ok: true; dispatch: Dispatch}
  | {ok: false; reason: ReopenRefusal};

// 同一派单上报后无人裁决、被退回重排的次数上限。达到上限后停在 reported 等人工处理，不再启动新进程。
export const STALE_SWEEP_LIMIT = 3;

export class DispatchWriteModel {
  private static instance: DispatchWriteModel | null = null;

  static of(): DispatchWriteModel {
    return (DispatchWriteModel.instance ??= new DispatchWriteModel());
  }

  // 追加一个派单（保留 `carryAttachments` 的继承语义）。
  appendDispatch(root: string, d: Dispatch): void {
    DispatchModel.of().mutateRows(root, (rows) => [...rows, DispatchWriteModel.of().carryAttachments(rows, d)]);
  }

  /**
   * 暂停一个派单。
   *
   * 幂等：已有标记时保留原时刻与来源。只写标记，`claimed` 不退为 `open`：需要同时改状态的
   * 批量暂停走 `PauseModel` 的 `pauseLiveDispatches`，由该方法判断原执行态。
   *
   * @returns 本次是否新写入标记。
   */
  holdDispatch(root: string, id: string, by: string, reason: string): boolean {
    let changed = false;
    DispatchModel.of().mutateRows(root, (rows) => {
      const idx = rows.findIndex((d) => d.id === id);
      if (idx < 0) return null;
      const cur = rows[idx] as Dispatch;
      if (DispatchReadsModel.of().dispatchPaused(cur)) return null;
      rows[idx] = {
        ...cur,
        paused_at: new Date().toISOString(),
        paused_by: by,
        paused_reason: reason,
        // 按单条派单暂停处理：调度门闩解除时不应一并放行，需由显式唤醒解除。
        paused_scope: "dispatch",
      } as Dispatch;
      changed = true;
      return rows;
    });
    return changed;
  }

  /**
   * 唤醒一个暂停的派单：只解除暂停标记。失败的派单退回 `open` 并清除终止字段，否则重派闸按
   * `retry_verdict` / `done_at` 拦截，唤醒后不会重新执行；`done` / `closed` 是终态，不予唤醒。
   * 写 `wake_at`：全局暂停仍在时，监工每轮补标记会跳过该派单。
   * @returns 未找到、未暂停或已结束时返回 null。
   */
  wakeDispatch(root: string, id: string): WakeResult | null {
    let from = "";
    const got = DispatchModel.of().mutateRow(root, id, (cur) => {
      from = String(cur.status ?? "");
      if (!DispatchReadsModel.of().dispatchPaused(cur)) return null;
      if (from === DISPATCH_STATUS.done || from === DISPATCH_STATUS.canceled) return null;

      const next: Dispatch = {...cur, wake_at: new Date().toISOString()} as Dispatch;
      delete next.paused_at;
      delete next.paused_by;
      delete next.paused_reason;
      delete next.paused_scope;
      delete next.paused_from;
      delete next.slot_held;
      // 暂停前为运行中的派单：暂停时写入的说明只描述等待原因，唤醒后清掉，避免界面继续显示旧的挂起提示。
      if (String(cur.paused_from ?? "") === "running") delete next.note;
      if (from === DISPATCH_STATUS.failed) {
        next.status = DISPATCH_STATUS.open;
        delete next.done_at;
        delete next.retry_verdict;
        delete next.retry_why;
        delete next.review_until;
        delete next.review_note;
        next.note = "已唤醒：退回排队";
      }
      return next;
    });
    if (!got.ok || !got.value.changed) return null;
    return {id, from, to: String(got.value.row.status)};
  }

  // 工作进程上报完成：只写事实，不改结论；标记“已上报，等裁决”。
  markReported(root: string, id: string, note: string, evidence = ""): Dispatch | null {
    const ev = String(evidence ?? "").trim();
    const got = DispatchModel.of().mutateRow(root, id, (cur) => {
      if (DispatchStatusModel.of().isTerminal(cur.status)) return null;
      return {
        ...cur,
        status: DISPATCH_STATUS.reported,
        // 记上报时刻：监工据此判断“上报后多久尚未裁决”，见 sweepReported。
        reported_at: new Date().toISOString(),
        ...(note ? {review_note: note} : {}),
        ...(ev ? {report_evidence: ev.slice(0, 4000)} : {}),
      } as Dispatch;
    });
    if (!got.ok || !got.value.changed) return null;
    TasksModel.of().syncTaskForDispatch(root, got.value.row);
    return got.value.row;
  }

  /**
   * 上报后长期无人裁决的派单：退回 `open` 交给重派。
   * 存在未答复问题的派单不处理（等待人工答复），退回次数超过上限也不再退回，交调用方转人工。
   */
  sweepReported(
    root: string,
    opts: { maxAgeMs?: number; awaiting?: ReadonlySet<string>; cap?: number } = {},
  ): { reopened: Dispatch[]; capped: Dispatch[] } {
    const maxAgeMs = opts.maxAgeMs ?? 10 * 60_000;
    const cap = opts.cap ?? STALE_SWEEP_LIMIT;
    const awaiting = opts.awaiting ?? new Set<string>();
    const replaced = DispatchReadsModel.of().chainReplacedIds(DispatchReadsModel.of().readDispatches(root));
    const now = Date.now();
    const reopened: Dispatch[] = [];
    const capped: Dispatch[] = [];
    DispatchModel.of().mutateRows(root, (rows) => {
      let changed = false;
      for (const d of rows) {
        if (d.status !== DISPATCH_STATUS.reported) continue;
        // 暂停同时冻结计时：暂停期间退回重派，会让“暂停前在等裁决”的派单在恢复后变成待重派。
        if (DispatchReadsModel.of().dispatchPaused(d)) continue;
        const at = Date.parse(String(d.reported_at ?? ""));
        // 无上报时刻的旧记录（本字段是后加的）：按已超时处理，一次清理积压。
        const age = Number.isFinite(at) ? now - at : Number.POSITIVE_INFINITY;
        if (age < maxAgeMs) continue;
        if (awaiting.has(d.id)) continue;
        // 已被后来的派单接续：历史派单不再退回，否则同一条链会并行执行两次。
        if (replaced.has(String(d.id))) continue;
        const sweeps = Number(d.stale_sweeps ?? 0) + 1;
        d.stale_sweeps = sweeps;
        changed = true;
        if (sweeps > cap) {
          // 达到上限即停止：留在 reported 等人工处理，不再退回重派。
          capped.push({...d});
          continue;
        }
        d.status = DISPATCH_STATUS.open;
        /*
         * 不写 `note`：退回是这一轮的动作，写入后会跟着派单进入下一轮。
         * 重新领取并再次上报后，该说明会变成“待裁决（上报后长时间无人裁决，退回排队）”
         * 这类自相矛盾的表述。退回通过事件（`dispatch_reported_stale`）与 `stale_sweeps` 记录。
         */
        reopened.push({...d});
      }
      return changed ? rows : null;
    });
    return {reopened, capped};
  }

  /**
   * 领取派单：只有 `open` 状态的派单可被领取。
   *
   * @returns 领到的派单；派单不存在或状态不是 `open` 时返回 null。
   */
  claimDispatch(root: string, id: string, worker: string, session = ""): Dispatch | null {
    const got = DispatchModel.of().mutateRow(root, id, (cur) => {
      if (cur.status !== DISPATCH_STATUS.open) return null;
      const next: Dispatch = {
        ...cur,
        status: DISPATCH_STATUS.claimed,
        worker,
        session,
        claimed_at: new Date().toISOString(),
      };
      /*
       * 让位标记到此为止：派单已被领走，恢复顺序与“已让位”均不再适用于该派单。
       * 保留不清除会让界面在其启动后仍标“已让位”，也会让下一次排队继续沿用旧序号。
       */
      delete next.yielded_at;
      delete next.yielded_by;
      delete next.yield_rank;
      /*
       * 结构变更标记同样到此为止：派单被退回重做，重新领取说明已按新上游开工。
       * 若不予清除，界面会一直标“待重做”，后续判定也会继续按旧结构处理该派单。
       */
      delete next.restructured_at;
      return next;
    });
    if (!got.ok || !got.value.changed) return null;
    return got.value.row;
  }

  /**
   * 结束一个派单：完成或失败。
   *
   * `by` 记操作人：监工裁决、失败回收均算监工；用户在界面上点击“手动完成”写 `user`。
   * 失败不展示操作人，但同样记录，便于排查判定方。
   * @returns 结束后的派单；派单不存在或已是终态时返回 null。
   */
  settle(
    root: string,
    id: string,
    status: typeof DISPATCH_STATUS.done | typeof DISPATCH_STATUS.failed,
    opts: { note?: string; by?: string } = {},
  ): Dispatch | null {
    const {note, by = ACTOR.supervisor} = opts;
    const got = DispatchModel.of().mutateRow(root, id, (cur) => {
      if (DispatchStatusModel.of().isTerminal(cur.status)) return null;
      const next: Dispatch = {
        ...cur,
        status,
        done_at: new Date().toISOString(),
        by,
        ...(note ? {note} : {}),
      } as Dispatch;
      /*
       * 结束的派单不再参与调度，暂停标记必须一并清除：保留会让看板将已结束的派单显示为暂停中，
       * 恢复调度时还会被视为待恢复的派单再处理一次。全局暂停期间结束的派单同样走这里。
       */
      delete next.paused_at;
      delete next.paused_by;
      delete next.paused_reason;
      delete next.paused_scope;
      delete next.paused_from;
      delete next.slot_held;
      return next;
    });
    if (!got.ok || !got.value.changed) return null;
    // 派单状态是事实，任务池是其投影，每次结束必须同步一次。
    TasksModel.of().syncTaskForDispatch(root, got.value.row);
    return got.value.row;
  }

  /**
   * 手动插队：将排队中的派单置顶。只接受 `open`——`claimed` 的进程已持有 prompt 正在运行，
   * 插队无意义；终态派单属于「重开」，走 `reopenDispatch` 或 `capitalist update … status open`。
   * 置顶不改记录顺序，只写 `promoted_at`，由 `compareQueueOrder` 参与排序。
   * @returns 置顶后的派单；派单不存在或不在排队态返回 null（调用方按 409 处理）。
   */
  promoteDispatch(root: string, id: string, by = "user", at = new Date().toISOString()): Dispatch | null {
    const got = DispatchModel.of().mutateRow(root, id, (cur) => {
      if (cur.status !== DISPATCH_STATUS.open) return null;
      return {...cur, urgent: true, promoted_at: at, promoted_by: by} as Dispatch;
    });
    if (!got.ok || !got.value.changed) return null;
    return got.value.row;
  }

  // 插队：将排队中的派单移至队首，但不抢占正在运行的进程。
  frontDispatch(root: string, id: string, by = "user", at = new Date().toISOString()): Dispatch | null {
    const got = DispatchModel.of().mutateRow(root, id, (cur) => {
      if (cur.status !== DISPATCH_STATUS.open) return null;
      return {...cur, front_at: at, front_by: by} as Dispatch;
    });
    if (!got.ok || !got.value.changed) return null;
    return got.value.row;
  }

  /**
   * 取消一个派单：关闭、中断、作废、撤回均走这里。`by` 是操作人，用户点击的写 `user`。
   * 取消是终态，不再执行、不再产出；用户取消的派单监工不得自动重派。
   */
  cancelDispatch(root: string, id: string, note?: string, by = "user"): Dispatch | null {
    const got = DispatchModel.of().mutateRow(root, id, (cur) => {
      // `failed` 必须能取消：用户取消失败的派单后，不再自动重派。
      if (DispatchStatusModel.of().isTerminal(cur.status) && cur.status !== DISPATCH_STATUS.failed) return null;

      const now = new Date().toISOString();
      const next: Dispatch = {
        ...cur,
        status: DISPATCH_STATUS.canceled,
        done_at: now,
        by,
        ...(note ? {note} : {}),
      };
      delete next.closed_at;
      delete next.closed_by;
      // 保留暂停标记会让“已取消”仍显示为暂停中，恢复调度时还会被再清除一次。
      delete next.paused_at;
      delete next.paused_by;
      delete next.paused_reason;
      delete next.paused_scope;
      delete next.paused_from;
      delete next.slot_held;
      return next;
    });
    if (!got.ok || !got.value.changed) return null;
    TasksModel.of().syncTaskForDispatch(root, got.value.row);
    return got.value.row;
  }

  // 原地重新排队：同一派单号退回 `open`，用于换模型重启与重新派发。
  //
  // 与重开同样受授权约束：用户取消或用户暂停的派单，监工的自动路径不得原地放回队列，
  // 否则暂停与取消会在换写法重启环节被绕开。用户本人的动作放行。
  // `grant` 无默认值，新增调用点必须表态。
  requeueDispatch(root: string, id: string, grant: ReopenGrant, note?: string): RequeueResult {
    const cur = DispatchModel.of().mutateRow(root, id, () => null);
    const row = cur.ok ? cur.value.row : null;
    const refused = ReopenRules.of().refuseRequeue(grant, row);
    if (refused) {
      if (refused === "user_canceled" || refused === "user_paused" || refused === "delivered") {
        LedgerModel.of().recordEvent(root, "reopen_refused", {
          dispatch: id,
          grant,
          reason: refused,
          via: "requeue",
          why: String(note ?? "").slice(0, 200),
        });
      }
      return {ok: false, reason: refused};
    }
    const got = DispatchModel.of().mutateRow(root, id, (c) => {
      // 已在排队：重复切换不应重排队列顺序。
      if (c.status === DISPATCH_STATUS.open) return null;

      const now = new Date().toISOString();
      const next = {
        ...c,
        status: DISPATCH_STATUS.open,
        wake_at: now,
        ...(note ? {note} : {}),
      } as Dispatch & { wake_at?: string; by?: string };
      delete next.done_at;
      /*
       * 保留 `by`：用户取消过的派单被本人重新放回队列后，记录上仍应能看出上一次是谁终结的。
       * 下一个终态写入时会覆盖该字段。
       */
      return next;
    });
    if (!got.ok) return {ok: false, reason: "missing"};
    if (!got.value.changed) return {ok: true, dispatch: got.value.row};
    TasksModel.of().syncTaskForDispatch(root, got.value.row);
    return {ok: true, dispatch: got.value.row};
  }

  // 同片上一个未结束的派单所带的附件，补充到本派单 action 末尾。
  private carryAttachments(rows: Dispatch[], d: Dispatch): Dispatch {
    // 只有“重派”才继承：同一片的任务未完成，重发一个派单时不能丢失用户提供的附件。
    if (d.source !== "requeue") return d;
    // 还须属于同一条派生链：同一片上的另一件事（另一次派单）不是该派单的前身。
    const chain = String((d as { lineage?: string }).lineage ?? "");
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const prev = rows[i];
      if (!prev || prev.id === d.id) continue;
      if (String(prev.shard ?? "") !== String(d.shard ?? "")) continue;
      const prevChain = String((prev as { lineage?: string }).lineage ?? "");
      if (chain && prevChain && chain !== prevChain) continue;
      // 只看最近一个同片派单：更早的附件已被该派单继承过一次，继续往前找会带出陈旧附件。
      if (prev.status === DISPATCH_STATUS.done || prev.status === DISPATCH_STATUS.review) return d;
      // 只继承用户直接提供的附件：上一张派单继承来的附件不再向下传递。
      const inheritedByPrev = new Set((prev.atts_inherited ?? []).map((p) => String(p)));
      const prevAtts = Array.isArray(prev.atts) ? prev.atts.map((p) => String(p)) : null;
      const source = prevAtts ?? AttachmentsRules.of().attachmentsIn(String(prev.action ?? ""));
      const own = source.filter((p) => p.trim() !== "" && !inheritedByPrev.has(p));
      if (own.length === 0) return d;
      const action = AttachmentsRules.of().withAttachmentLines(String(d.action ?? ""), own);
      if (action === d.action) return d;
      const already = new Set(d.atts_inherited ?? []);
      for (const p of own) already.add(p);
      const atts = [...new Set([...(d.atts ?? []).map((p) => String(p)), ...own])];
      return {...d, action, atts, atts_inherited: [...already]} as Dispatch;
    }
    return d;
  }
}
