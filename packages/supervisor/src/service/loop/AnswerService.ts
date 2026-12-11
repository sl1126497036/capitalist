/** 用户答复：关闭问题、记录答复，并将答复送回原派单。
 *  答复须送达工作进程才能生效：派单已结束时重开一条派单，进行中的派单直接投递；全局问题仍写入下一步。 */

import {DispatchPatchModel} from "../../model/dispatch/DispatchPatchModel";
import {InboxModel, type InboxRecord} from "../../model/dispatch/InboxModel";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {DispatchWriteModel} from "../../model/dispatch/DispatchWriteModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {TaskStateModel} from "../../model/record/TaskStateModel";
import {DispatchReadsModel, type Dispatch} from "../../model/record/DispatchReadsModel";
import {ReopenDispatchService} from "../ReopenDispatchService";
import {AskHoldService} from "./AskHoldService";
import {DirectivesService} from "./DirectivesService";
import {MqService} from "./MqService";
import {WrapUpService} from "./WrapUpService";
import {WORKER_STATUS, WorkersModel} from "../../model/record/WorkersModel";


// 仍在执行的派单状态。其余状态视为已结束，答复需要重开一条派单才能生效。
const LIVE_STATUS: ReadonlySet<string> = new Set([
  DISPATCH_STATUS.open,
  DISPATCH_STATUS.claimed,
  DISPATCH_STATUS.reported,
  DISPATCH_STATUS.review,
]);


export interface AnswerInput {
  // 自由作答或补充说明。
  text?: string;
  // 单选的选项原文。
  choice?: string;
  by?: "user" | "supervisor";
}


export interface AnswerResult {
  ok: boolean;
  // 失败原因，成功时为空。
  why: string;
  // 答复送达的派单 id：重开时为新派单，原派单仍执行时为原派单的 id。全局问题为空。
  resumed: string;
  // 命中的分片重派计数被重置时，为分片名。
  reset: string;
}

export class AnswerService {
  private static instance: AnswerService | null = null;

  static of(): AnswerService {
    return (AnswerService.instance ??= new AnswerService());
  }

  /**
   * 查找问题记录：与 {@link answerAsk} 一致，先按编号，再按正文匹配。
   * 早期记录无编号，只能按正文查找。
   */
  private findAsk(root: string, id: string): InboxRecord | undefined {
    const rows = InboxModel.of().readInbox(root).rows.filter((r) => r.type === "ask");
    const exact = rows.find((r) => r.id === id);
    if (exact) return exact;
    return rows.find((r) => String(r.text ?? r.question ?? "").includes(id));
  }

  // 选项与自由文本合并成一段答复。选择项不在给定范围内时拒绝，避免记录与实际选项不符。
  private composeAnswer(ask: InboxRecord, input: AnswerInput): { text: string; why: string } {
    const choice = String(input.choice ?? "").trim();
    const note = String(input.text ?? "").trim();
    const options = Array.isArray(ask.options) ? ask.options.map((x) => String(x)) : [];
    if (choice && options.length > 0 && !options.includes(choice)) {
      return {text: "", why: `选项不在可选范围内：${choice}`};
    }
    if (choice && note) return {text: `${choice}\n补充说明：${note}`, why: ""};
    const text = choice || note;
    return {text, why: text ? "" : "答复为空"};
  }

  /*
   * 重派上限类问题的裁决本身即放行该分片：记录一次重置，否则失败计数仍超上限，
   * 下一轮调度会重新登记同一条问题。
   */
  private resetRetryCap(root: string, question: string): string {
    const capLabel = /重派上限\s+([^\s：:，,]+)/.exec(question)?.[1] ?? "";
    if (!capLabel) return "";
    TaskStateModel.of().update(root, (s) => {
      const map = {...((s.retry_resets as Record<string, string> | undefined) ?? {})};
      map[capLabel] = new Date().toISOString();
      s.retry_resets = map;
    });
    return capLabel;
  }

  /**
   * 将答复送回派单：先写投递记录，再按派单状态决定重开还是解除挂起。
   * 重开后新派单沿原派生链领取这条记录，排队中的派单启动时并入正文；答复即视为恢复调度。
   */
  private resumeDispatch(root: string, id: string, text: string, askId: string): string {
    let d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id) as Dispatch | undefined;
    if (!d) return "";
    /*
     * 停在提问处、进程已退出的派单：这次尝试已无法继续，先结束再由重开接续。
     * 若不先结束，答复须待回收判为失败并重派后才生效，徒增一轮失败。
     */
    if (String(d.status ?? "") === DISPATCH_STATUS.claimed && !AnswerService.of().workerAlive(root, d.id)) {
      DispatchWriteModel.of().settle(root, d.id, DISPATCH_STATUS.failed, {
        note: `停在提问处（问${askId}），答复后重开`,
      });
      d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id) as Dispatch | undefined;
      if (!d) return "";
    }
    DirectivesService.of().appendDirective(root, {
      text,
      shard: d.shard ?? null,
      lineage: String((d as { lineage?: string }).lineage ?? d.id),
      target: String(d.id),
      via: "capitalist",
      audience: "worker",
    });
    /*
     * 上报后进程已退出（挂起等待答复）的派单，答复到达即重开，无需等待 sweep 的十分钟：
     * 这条派单持续占用并发槽位，继续等待只会无谓占用并发名额。
     */
    const hung = String(d.status ?? "") === DISPATCH_STATUS.reported && !AnswerService.of().workerAlive(root, d.id);
    const live = LIVE_STATUS.has(String(d.status ?? "")) && !hung;
    const fresh = live ? null : ReopenDispatchService.of().reopenSettledDispatch(root, d.id, `用户答复 问${askId} 后继续执行`);
    if (live) {
      DispatchPatchModel.of().patchDispatch(root, d.id, {
        paused_at: undefined,
        paused_by: undefined,
        paused_reason: undefined,
        paused_scope: undefined,
      });
    }
    return String(fresh?.id ?? d.id);
  }

  // 派单是否仍有存活进程：有则不算挂起，答复只投递不重开。
  private workerAlive(root: string, dispatch: string): boolean {
    return WorkersModel.of().listWorkers(root).some(
      (w) =>
        String(w.dispatch ?? "") === dispatch &&
        (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting),
    );
  }

  /**
   * 答复一条问题。
   *
   * @returns 是否写入、失败原因、答复送达的派单，以及重置的分片。
   */
  answerQuestion(root: string, id: string, input: AnswerInput): AnswerResult {
    const ask = AnswerService.of().findAsk(root, id);
    if (!ask) return {ok: false, why: `未找到问题 ${id}`, resumed: "", reset: ""};
    const {text, why} = AnswerService.of().composeAnswer(ask, input);
    if (!text) return {ok: false, why, resumed: "", reset: ""};

    const res = InboxModel.of().answerAsk(root, ask.id, text, {
      by: input.by ?? "user",
      choice: String(input.choice ?? "")
    });
    if (!res.ok) return {ok: false, why: `未找到问题 ${id}`, resumed: "", reset: ""};
    /*
     * 答复即解除本次提问的挂起：仅唤醒以 `asked:<本问题>` 标记的派单，
     * 用户手动暂停与调度暂停均不受影响。
     */
    AskHoldService.of().release(root, ask.id);
    // 收尾补派的确认由 WrapUpService 认领：答复只决定补不补，不写下一步，也不重开派单。
    const gap: { choice?: string; text?: string } = {};
    if (input.choice !== undefined) gap.choice = input.choice;
    if (input.text !== undefined) gap.text = input.text;
    if (WrapUpService.of().answerGapAsk(root, ask.id, gap)) {
      LedgerModel.of().recordEvent(root, "ask_answered", {ask: ask.id, text: text.slice(0, 200)});
      return {ok: true, why: "", resumed: "", reset: ""};
    }
    const reset = AnswerService.of().resetRetryCap(root, res.text);

    const target = String(ask.dispatch ?? "");
    if (!target) {
      // 全局问题无可回送的派单，答复写入下一步，工作进程下一轮读取。
      if (TaskStateModel.of().update(root, (s) => {
        s.next_action = text;
      }) === null) {
        return {ok: false, why: "状态写入冲突，答复已记录但下一步未更新", resumed: "", reset};
      }
      LedgerModel.of().recordEvent(root, "ask_answered", {ask: ask.id, text: text.slice(0, 200)});
      return {ok: true, why: "", resumed: "", reset};
    }
    // 答复即授权：这条链的重做预算重新计算，后续判定才会实际执行，而非降级为静默放弃。
    const answered = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === target);
    MqService.of().resetTriageChain(String((answered as { lineage?: string } | undefined)?.lineage ?? target));
    const resumed = AnswerService.of().resumeDispatch(root, target, text, ask.id);
    LedgerModel.of().recordEvent(root, "ask_answered", {
      ask: ask.id,
      text: text.slice(0, 200),
      dispatch: resumed,
      reopened: resumed !== target,
    });
    return {ok: true, why: "", resumed, reset};
  }
}
