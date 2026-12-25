/** 提问期间的挂起：暂停被提问的任务以等待答复，答复到达后恢复调度。
 *
 *  挂起有两层，代价不同：
 *  - 同一任务：问题转用户后立即活动挂起——仍有存活进程时先停止进程，再把 claimed 退回 open 并保留名额；
 *    进程已自行退出时由退出回收调用 `hibernateAfterAskExit` 兜底。监工在线受理（to=supervisor）期间不挂起，
 *    工作进程在 ask 命令内同步等待监工答复。
 *  - 其他任务：监工判定答复会影响其他任务时，使用 `pause-tasks` 显式暂停。这类暂停必须记录：
 *    暂停的派单须能被答复解除，因此将 `paused_reason` 设为 `asked:<问题 id>`，答复时按前缀逐条恢复。
 *
 *  两层均不涉及 `pause.json`：那是调度暂停，会停止整个循环，与“等待答复”并不相同。
 */

import {INBOX_STATUS, InboxModel, type InboxRecord} from "../../model/dispatch/InboxModel";
import {AskAnswerRules} from "../../domain/ask/AskAnswerRules";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {TasksModel} from "../../model/record/TasksModel";
import {DispatchWriteModel} from "../../model/dispatch/DispatchWriteModel";
import {WORKER_STATUS, WorkersModel} from "../../model/record/WorkersModel";
import {PauseService} from "./PauseService";


// 暂停标记中区分“问题挂起”的前缀：仅本服务添加的标记在答复时解除。
const ASK_PAUSE_PREFIX = "asked:";


// 一次按任务暂停的结果：实际挂起的任务号、添加标记的派单，以及跳过的派单（通常是被提问的派单）。
export interface HoldOutcome {
  tasks: number[];
  marked: string[];
  skipped: string[];
}


export class AskHoldService {
  private static instance: AskHoldService | null = null;

  static of(): AskHoldService {
    return (AskHoldService.instance ??= new AskHoldService());
  }

  // 派单所属任务：`71-2` 属于 71，非新格式编号返回 0。
  taskNoOf(dispatch: unknown): number {
    return TasksModel.of().taskNoOfDispatchId(String(dispatch ?? ""));
  }

  /** 存在未结派单的任务号，`DO: pause-tasks all` 的范围。已收尾的任务不包含在内：这类任务没有可暂停的对象。 */
  openTaskNos(root: string): number[] {
    const nos = new Set<number>();
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      if (DispatchStatusModel.of().isTerminal(String(d.status ?? ""))) continue;
      const no = AskHoldService.of().taskNoOf(d.id);
      if (no > 0) nos.add(no);
    }
    return [...nos].sort((a, b) => a - b);
  }

  /**
   * 有未答问题的任务号。
   *
   * 两个来源：问题所属任务，以及仍带有问题暂停标记的派单所属任务。
   * 仅依据标记，不依据记录中的挂起范围：用户手动唤醒某条任务后，这条任务应恢复调度，
   * 不应因问题未答复而再次阻止。分片不是任务边界，同分片中的其他任务不受影响。
   */
  blockedTaskNos(root: string): Set<number> {
    const nos = new Set<number>();
    const rows = InboxModel.of().readInbox(root).rows;
    const asks = rows.filter((q) => q.type === "ask" && q.status === INBOX_STATUS.open);
    /*
     * 已作答、结论尚未落地的答复也挂起该任务：结论出来之前放开，派单会被重新拉起，
     * 答复会进入一个本不该存在的进程。
     */
    const waiting = new Set(AskAnswerRules.of().pendingOf(rows).map((a) => a.qid));
    if (asks.length === 0 && waiting.size === 0) return nos;
    const open = new Set(asks.map((q) => String(q.id)));
    const asksById = new Map(rows.filter((r) => r.type === "ask").map((r) => [String(r.id), r]));
    for (const id of [...open, ...waiting]) {
      const own = AskHoldService.of().taskNoOf(asksById.get(id)?.dispatch);
      if (own > 0) nos.add(own);
    }
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      const reason = String(d.paused_reason ?? "");
      if (!reason.startsWith(ASK_PAUSE_PREFIX)) continue;
      if (!open.has(reason.slice(ASK_PAUSE_PREFIX.length))) continue;
      const no = AskHoldService.of().taskNoOf(d.id);
      if (no > 0) nos.add(no);
    }
    return nos;
  }

  /**
   * 派单当前尚未落地的提问：包括待用户回答的问题，以及用户已回答但结论仍在判定中的问题。
   * 从后向前取最新一条，追问期间以新问题为准。
   */
  decisionForDispatch(root: string, dispatchId: unknown): InboxRecord | undefined {
    const id = String(dispatchId ?? "");
    if (!id) return undefined;
    const rows = InboxModel.of().readInbox(root).rows;
    const pending = new Set(AskAnswerRules.of().pendingOf(rows).map((answer) => answer.qid));
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const q = rows[i] as InboxRecord;
      if (q.type !== "ask" || String(q.dispatch ?? "") !== id) continue;
      if (q.status === INBOX_STATUS.open || pending.has(String(q.id))) return q;
    }
    return undefined;
  }

  /** 是否进入人工等待链路。旧问题没有受理方字段时按用户问题处理。 */
  isUserRoutedAsk(ask: InboxRecord | undefined): boolean {
    return Boolean(ask) && String(ask?.to ?? "user") === "user";
  }

  /**
   * 看板使用的提问状态：等待用户输入，或用户已答复但结论尚未落地。
   * 同一派单同时存在多条记录时，判定中的状态优先，避免界面短暂回跳成“暂停中”。
   */
  boardStatesByDispatch(root: string): Map<string, "waiting" | "answering"> {
    const rows = InboxModel.of().readInbox(root).rows;
    const asksById = new Map(
      rows.filter((row) => row.type === "ask").map((row) => [String(row.id), row as InboxRecord]),
    );
    const out = new Map<string, "waiting" | "answering">();
    const mark = (ask: InboxRecord | undefined, state: "waiting" | "answering"): void => {
      if (!ask || !this.isUserRoutedAsk(ask)) return;
      const dispatch = String(ask.dispatch ?? "");
      if (!dispatch) return;
      if (state === "answering" || !out.has(dispatch)) out.set(dispatch, state);
    };

    // 答复写入时问题会先变成 answered，因此判定中状态不能只扫描 open 问题。
    for (const answer of AskAnswerRules.of().pendingOf(rows)) {
      mark(asksById.get(String(answer.qid)), "answering");
    }
    for (const ask of asksById.values()) {
      if (ask.status === INBOX_STATUS.open) mark(ask, "waiting");
    }
    return out;
  }

  /**
   * 问题转用户后立即挂起其所属派单：仍有存活进程时先停止，避免提问窗口出现后工作进程继续执行。
   * 跳过已挂起、已终结或状态不可暂停的派单，使升级入口与每轮补偿重复调用时保持幂等。
   */
  holdForUserEscalation(root: string, ask: InboxRecord): boolean {
    const id = String(ask.dispatch ?? "");
    const qid = String(ask.id ?? "");
    if (!id || !qid) return false;
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === id);
    if (!d || DispatchStatusModel.of().isTerminal(String(d.status ?? ""))) return false;
    if (DispatchReadsModel.of().dispatchPaused(d)) return false;
    const status = String(d.status ?? "");
    if (status !== DISPATCH_STATUS.claimed && status !== DISPATCH_STATUS.open) return false;
    const live = AskHoldService.of().liveWorkers(root, id);
    // 可见窗口进程由用户管理，监工不得结束；待其结束回合后由退出回收挂起，避免状态与窗口进程脱节。
    if (live.some((w) => w.mode === "visible")) return false;
    const alive = status === DISPATCH_STATUS.claimed && live.length > 0;
    return AskHoldService.of().holdWaitingDispatch(root, id, qid, {stopWorkers: alive, active: alive});
  }

  /**
   * 每轮补偿：对所有已转用户但派单尚未挂起的 open 问题统一执行活动挂起。
   * 覆盖工作进程内 ask 等待超时自行升级、监工重启后遗留的 `to=user` 问题；事件入口即时挂起遗漏时亦由此兜底。
   */
  reconcileUserHolds(root: string): number {
    const asks = InboxModel.of()
      .openInboxAsks(root)
      .filter((q) => AskHoldService.of().isUserRoutedAsk(q));
    let marked = 0;
    for (const ask of asks) {
      if (AskHoldService.of().holdForUserEscalation(root, ask)) marked += 1;
    }
    return marked;
  }

  // 派单上状态为 running/starting 的进程记录；与 GuardHoldService 使用同一判定口径。
  private liveWorkers(root: string, dispatchId: string) {
    const id = String(dispatchId ?? "");
    if (!id) return [];
    return WorkersModel.of()
      .listWorkers(root)
      .filter(
        (w) =>
          String(w.dispatch ?? "") === id &&
          (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting),
      );
  }

  /**
   * 工作进程按 ask 结束回合后，把原派单就地挂到问题上：状态退回排队但保留并发名额，
   * 不记失败、不换派单号。答复到达后由同一派单、同一会话拉起。
   */
  hibernateAfterAskExit(root: string, dispatchId: string, expectedAskId: string): string {
    const id = String(dispatchId ?? "");
    const askId = String(expectedAskId ?? "");
    if (!id || !askId) return "";
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === id);
    if (!d || String(d.status ?? "") !== DISPATCH_STATUS.claimed || DispatchReadsModel.of().dispatchPaused(d)) return "";
    const ask = AskHoldService.of().decisionForDispatch(root, id);
    if (!ask || String(ask.id) !== askId || !AskHoldService.of().isUserRoutedAsk(ask)) return "";
    return AskHoldService.of().holdWaitingDispatch(root, id, askId) ? askId : "";
  }

  /**
   * 将等待用户答复的派单写成 ask 挂起。允许 claimed 与 open：前者是进程仍存活或刚退出，
   * 后者可能已在答复判定期间解除过旧问题标记，随后结论转为继续追问。
   *
   * 活动挂起传 `active + stopWorkers`，先停止存活进程再退回 open；退出回收与“再问一句”时进程已不在，
   * 使用缺省参数仅写暂停标记，事件保持 `hibernated` 形状。
   */
  holdWaitingDispatch(
    root: string,
    dispatchId: string,
    askId: string,
    opts: {stopWorkers?: boolean; active?: boolean} = {},
  ): boolean {
    const id = String(dispatchId ?? "");
    const qid = String(askId ?? "");
    if (!id || !qid) return false;
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === id);
    if (!d || DispatchReadsModel.of().dispatchPaused(d)) return false;
    const status = String(d.status ?? "");
    if (status !== DISPATCH_STATUS.claimed && status !== DISPATCH_STATUS.open) return false;
    const active = opts.active === true;

    PauseService.of().pauseDispatches(root, [id], {
      by: "supervisor",
      reason: `${ASK_PAUSE_PREFIX}${qid}`,
      holdSlot: true,
      reserveSlot: true,
      stopWorkers: opts.stopWorkers === true,
      scope: "ask",
      note: "等待用户答复；答复后沿用原会话继续",
    });
    const taskNo = AskHoldService.of().taskNoOf(id);
    LedgerModel.of().recordEvent(root, "tasks_held_by_ask", {
      ask: qid,
      tasks: taskNo > 0 ? [taskNo] : [],
      dispatches: [id],
      ...(active ? {stopped: true} : {hibernated: true}),
    });
    return true;
  }

  /**
   * 按问题暂停一组任务：保留并发名额，不停止进程。
   *
   * 被提问的派单在运行中不由此处添加标记，避免把存活进程的 claimed 状态提前改回 open；
   * 工作进程正常结束回合后由退出回收调用 holdWaitingDispatch 挂起。已上报待裁决的派单也不在这里拦截。
   *
   * @param except 不参与挂起的派单，通常是被提问的派单。
   */
  holdTasks(root: string, askId: string, taskNos: readonly number[], except: readonly string[] = []): HoldOutcome {
    const want = new Set(taskNos.map((n) => Math.trunc(n)).filter((n) => n > 0));
    const skip = new Set(except.map((x) => String(x)));
    const ids: string[] = [];
    const skipped: string[] = [];
    if (want.size === 0) return {tasks: [], marked: [], skipped};
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      if (!want.has(AskHoldService.of().taskNoOf(d.id))) continue;
      if (skip.has(String(d.id))) {
        skipped.push(String(d.id));
        continue;
      }
      if (!DispatchReadsModel.of().dispatchPaused(d)) ids.push(String(d.id));
    }
    if (ids.length === 0) return {tasks: [...want], marked: [], skipped};
    PauseService.of().pauseDispatches(root, ids, {
      by: "supervisor",
      reason: `${ASK_PAUSE_PREFIX}${askId}`,
      holdSlot: true,
      // 这些派单需要保留状态等待答复后继续，停止进程会把暂停变成中断。
      stopWorkers: false,
      // 来源记为问题挂起：答复解除之前，调度门闩移除也不应放行。
      scope: "ask",
    });
    const tasks = [...new Set(ids.map((id) => AskHoldService.of().taskNoOf(id)))].filter((n) => n > 0);
    LedgerModel.of().recordEvent(root, "tasks_held_by_ask", {ask: askId, tasks, dispatches: ids});
    return {tasks, marked: ids, skipped};
  }

  /** 解除本问题添加的暂停标记：仅处理 `asked:<本问题>` 的派单，用户手动暂停不受影响。
   *  `why` 是唤醒原因；答复时使用默认值，关闭问题时由调用方传入关闭原因。 */
  release(
    root: string,
    askId: string,
    why = `答复 问${askId}`,
    opts: {silentOwnWake?: boolean} = {},
  ): string[] {
    const prefix = `${ASK_PAUSE_PREFIX}${askId}`;
    const ask = InboxModel.of().readInbox(root).rows.find((r) => r.type === "ask" && String(r.id) === askId);
    const ownDispatch = String(ask?.dispatch ?? "");
    const ids = DispatchReadsModel.of()
      .readDispatches(root)
      .filter((d) => String(d.paused_reason ?? "") === prefix)
      .map((d) => String(d.id));
    for (const id of ids) {
      // 答复续接时，被提问派单的休眠/唤醒是内部状态迁移，不写“消息唤醒”事件，避免看板出现一次退出重开。
      if (opts.silentOwnWake && id === ownDispatch) DispatchWriteModel.of().wakeDispatch(root, id);
      else PauseService.of().wakeDispatch(root, id, why);
    }
    if (ids.length > 0) LedgerModel.of().recordEvent(root, "tasks_released_by_ask", {ask: askId, dispatches: ids});
    return ids;
  }

  /** 问题当前关联哪些任务：问题所属任务，以及仍带有问题标记的派单所属任务，供界面显示影响范围。 */
  heldTasksOf(root: string, ask: InboxRecord): number[] {
    const nos = new Set<number>();
    const own = AskHoldService.of().taskNoOf(ask.dispatch);
    if (own > 0) nos.add(own);
    const prefix = `${ASK_PAUSE_PREFIX}${String(ask.id)}`;
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      if (String(d.paused_reason ?? "") !== prefix) continue;
      const no = AskHoldService.of().taskNoOf(d.id);
      if (no > 0) nos.add(no);
    }
    return [...nos].sort((a, b) => a - b);
  }
}
