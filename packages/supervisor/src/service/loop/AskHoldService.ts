/** 提问期间的挂起：暂停被提问的任务以等待答复，答复到达后恢复调度。
 *
 *  挂起有两层，代价不同：
 *  - 同一任务：不写入任何状态，仅依靠调度判定“该任务存在未答问题”便不再创建新派单。用户答复后，
 *    记录中无残留标记，下一轮自然恢复。第一层覆盖多数场景，也无需清理。
 *  - 其他任务：监工判定答复会影响其他任务时，使用 `pause-tasks` 显式暂停。这类暂停必须记录：
 *    暂停的派单须能被答复解除，因此将 `paused_reason` 设为 `asked:<问题 id>`，答复时按前缀逐条恢复。
 *
 *  两层均不涉及 `pause.json`：那是调度暂停，会停止整个循环，与“等待答复”并不相同。
 */

import {INBOX_STATUS, InboxModel, type InboxRecord} from "../../model/dispatch/InboxModel";
import {AskAnswerRules} from "../../domain/ask/AskAnswerRules";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {TasksModel} from "../../model/record/TasksModel";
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
   * 按问题暂停一组任务：保留并发名额，不停止进程。
   *
   * 被提问的派单本身不添加标记。这条派单可能正在运行（进程中持有该问题的上下文），也可能已上报待裁决；
   * 前者若标记为暂停，状态将改回 `open`，进程退出时视为“无进程认领”并记为一次失败。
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
  release(root: string, askId: string, why = `答复 问${askId}`): string[] {
    const prefix = `${ASK_PAUSE_PREFIX}${askId}`;
    const ids = DispatchReadsModel.of()
      .readDispatches(root)
      .filter((d) => String(d.paused_reason ?? "") === prefix)
      .map((d) => String(d.id));
    for (const id of ids) PauseService.of().wakeDispatch(root, id, why);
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
