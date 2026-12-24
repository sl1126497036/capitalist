// 用户答复：记录答复，交调度层解析，再按结论落地。答复先落盘、判定在调度轮次里做：判定要几十秒，
// 不能让请求等待该判定，也不能在结论出来前把派单放回队列——否则答复会进入一个本不该拉起的进程。
// 监工自身的答复（CLI、受理工作进程提问）是指令，写入即送达，不进判定。

import {DispatchPatchModel} from "../../model/dispatch/DispatchPatchModel";
import {PrerequisitesRules} from "../../model/rules/PrerequisitesRules";
import {InboxModel, INBOX_STATUS, type InboxRecord} from "../../model/dispatch/InboxModel";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {DispatchWriteModel} from "../../model/dispatch/DispatchWriteModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {TaskStateModel} from "../../model/record/TaskStateModel";
import {DispatchReadsModel, type Dispatch} from "../../model/record/DispatchReadsModel";
import {ReopenDispatchService} from "../ReopenDispatchService";
import {AskHoldService} from "./AskHoldService";
import {DirectivesService} from "./DirectivesService";
import {MqService} from "./MqService";
import {TakeoverService} from "./TakeoverService";
import {WrapUpService} from "./WrapUpService";
import {WORKER_STATUS, WorkersModel} from "../../model/record/WorkersModel";
import {ANSWER_OUTCOME, AskAnswerRules, type AnswerOutcome, type PendingAnswer} from "../../domain/ask/AskAnswerRules";
import {REOPEN_GRANT, ReopenRules, type ReopenGrant, type ReopenRefusal} from "../../domain/dispatch/ReopenRules";
import {TriageService, type AnswerJudgementInput, type AnswerVerdict} from "../judge/TriageService";


// 仍在执行的派单状态。其余状态视为已结束，答复需要重开一条派单才能生效。
const LIVE_STATUS: ReadonlySet<string> = new Set([
  DISPATCH_STATUS.open,
  DISPATCH_STATUS.claimed,
  DISPATCH_STATUS.reported,
  DISPATCH_STATUS.review,
]);

// 单条答复判定的总时长上限。判定通道自身的超时只能发现长时间无输出的调用，无法覆盖输出中途停滞；
// 答复落地串行执行，任一调用不返回都会阻塞后续答复，因此另设总超时。
const JUDGE_TIMEOUT_MS = 120_000;


// 一条答复与其结论：判定给出结论后，执行只依赖该答复及其结论。
interface Landing {
  ask: InboxRecord;
  item: PendingAnswer;
  outcome: AnswerOutcome;
  verdict: AnswerVerdict;
}


// 答复落地的入参：要送回的派单、答复原文、来源问题与授权。
interface ResumeInput {
  root: string;
  id: string;
  text: string;
  askId: string;
  grant: ReopenGrant;
}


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
  // 答复已记录、等调度层解析结论；此时 `resumed` 为空，落地结果见监工消息流。
  pending?: boolean;
}


export class AnswerService {
  private static instance: AnswerService | null = null;

  static of(): AnswerService {
    return (AnswerService.instance ??= new AnswerService());
  }

  // 落地是否在进行：一条答复的判定要几十秒，不能让调度轮次等待该判定，也不能同时处理两批。
  private running: Promise<void> | null = null;

  /**
   * 查找问题记录：与 {@link InboxModel.answerAsk} 一致，先按编号，再按正文匹配。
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

  // 将答复送回派单：先写投递记录，再按派单状态决定重开还是解除挂起。重开后新派单沿原派生链
  // 领取该记录，答复即视为恢复调度；`grant` 决定用户终结过的派单能否重开——只有用户本人的答复可以。
  private resumeDispatch(
    input: ResumeInput,
  ): {resumed: string; refused: ReopenRefusal | ""} {
    const {root, id, text, askId, grant} = input;
    let d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id) as Dispatch | undefined;
    if (!d) return {resumed: "", refused: ""};
    /*
     * 停在提问处、进程已退出的派单：这次尝试已无法继续，先结束再由重开接续。
     * 若不先结束，答复须待回收判为失败并重派后才生效，徒增一轮失败。
     */
    if (String(d.status ?? "") === DISPATCH_STATUS.claimed && !AnswerService.of().workerAlive(root, d.id)) {
      DispatchWriteModel.of().settle(root, d.id, DISPATCH_STATUS.failed, {
        note: `停在提问处（问${askId}），答复后重开`,
      });
      d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === id) as Dispatch | undefined;
      if (!d) return {resumed: "", refused: ""};
    }
    DirectivesService.of().appendDirective(root, {
      text,
      shard: d.shard ?? null,
      lineage: PrerequisitesRules.of().lineageOf(d),
      target: String(d.id),
      via: "capitalist",
      audience: "worker",
    });
    /*
     * 上报后进程已退出（挂起等待答复）的派单，答复到达即重开，无需等待 sweep 的十分钟：
     * 这条派单持续占用并发槽位，继续等待只是空耗名额。
     */
    const hung = String(d.status ?? "") === DISPATCH_STATUS.reported && !AnswerService.of().workerAlive(root, d.id);
    const live = LIVE_STATUS.has(String(d.status ?? "")) && !hung;
    if (live) {
      DispatchPatchModel.of().patchDispatch(root, d.id, {
        paused_at: undefined,
        paused_by: undefined,
        paused_reason: undefined,
        paused_scope: undefined,
        paused_from: undefined,
        slot_held: undefined,
        silent_start: true,
        resume_reason: "ask_answer",
      });
      return {resumed: String(d.id), refused: ""};
    }
    const fresh = ReopenDispatchService.of().reopenSettledDispatch(root, d.id, `用户答复 问${askId} 后继续执行`, grant);
    if (!fresh.ok) return {resumed: "", refused: fresh.reason};
    DispatchPatchModel.of().patchDispatch(root, fresh.dispatch.id, {silent_start: true, resume_reason: "ask_answer"});
    return {resumed: String(fresh.dispatch.id), refused: ""};
  }

  // 派单是否仍有存活进程：有则不算挂起，答复只投递不重开。
  private workerAlive(root: string, dispatch: string): boolean {
    return WorkersModel.of().listWorkers(root).some(
      (w) =>
        String(w.dispatch ?? "") === dispatch &&
        (w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting),
    );
  }

  // 答复一条问题。用户答复只落盘，结论由 {@link applyPending} 在落地阶段给出；监工的答复是指令，
  // 直接送达并当场给出结果——该答复无需解析。
  // 返回值：是否写入、失败原因、答复送达的派单（用户答复尚未落地时为空）、重置的分片。
  answerQuestion(root: string, id: string, input: AnswerInput): AnswerResult {
    const ask = AnswerService.of().findAsk(root, id);
    if (!ask) return {ok: false, why: `未找到问题 ${id}`, resumed: "", reset: ""};
    // 已关闭的问题不再接受答复：所属派单或批次已经结束，答复没有投递对象。判定期间重复提交的答复除外，此时问题仍为 answered 状态。
    if (String(ask.status) === INBOX_STATUS.superseded) {
      return {ok: false, why: `问题已关闭，不再接受答复：${id}`, resumed: "", reset: ""};
    }
    const {text, why} = AnswerService.of().composeAnswer(ask, input);
    if (!text) return {ok: false, why, resumed: "", reset: ""};

    const by = input.by ?? "user";
    const res = InboxModel.of().answerAsk(root, ask.id, text, {by, choice: String(input.choice ?? "")});
    if (!res.ok) return {ok: false, why: `未找到问题 ${id}`, resumed: "", reset: ""};

    // 收尾补派的确认由 WrapUpService 认领：答复只决定是否补派，不写下一步，也不重开派单。
    const gap: { choice?: string; text?: string } = {};
    if (input.choice !== undefined) gap.choice = input.choice;
    if (input.text !== undefined) gap.text = input.text;
    const claim = WrapUpService.of().claimGapAsk(root, ask.id, gap);
    if (claim) {
      /*
       * 认领后立即写入答复结论，再下发补派。缺少这一步，答复会停留在“已作答、无结论”状态，
       * 下一轮按普通答复重新判定，并可能再次生成补派问题。
       */
      const marked = InboxModel.of().markAnswerOutcome(
        root,
        ask.id,
        claim.fill ? ANSWER_OUTCOME.instruct : ANSWER_OUTCOME.discard,
        text,
      );
      if (!marked) return {ok: false, why: "答复未能落盘，请重试", resumed: "", reset: ""};
      WrapUpService.of().landGapAsk(root, claim);
      AskHoldService.of().release(root, ask.id);
      LedgerModel.of().recordEvent(root, "ask_answered", {ask: ask.id, text: text.slice(0, 200), by});
      return {ok: true, why: "", resumed: "", reset: ""};
    }
    // 监工的答复写入即落地：结论先写、动作后做，判定与重放都不再处理该答复。
    if (by === "supervisor") {
      InboxModel.of().markAnswerOutcome(root, ask.id, ANSWER_OUTCOME.instruct, text);
      return AnswerService.of().deliverNow(root, ask, text);
    }

    /*
     * 用户答复到此为止：挂起先不解除，派单也不动。判定要几十秒，该期间放开挂起，
     * 派单会被重新拉起，答复会进入一个本不该存在的进程。
     */
    LedgerModel.of().recordEvent(root, "ask_answered", {
      ask: ask.id,
      text: text.slice(0, 200),
      by,
      pending: true,
    });
    return {ok: true, why: "", resumed: "", reset: "", pending: true};
  }

  // 问题正文：早期记录把问题写在 `question` 字段，两处均读取。
  private questionOf(ask: InboxRecord): string {
    return String(ask.text ?? (ask as { question?: string }).question ?? "");
  }

  // 监工答复的送达：按原路径送回派单，或写入下一步。
  private deliverNow(root: string, ask: InboxRecord, text: string): AnswerResult {
    AskHoldService.of().release(root, ask.id, `答复 问${ask.id}`, {silentOwnWake: true});
    const reset = AnswerService.of().resetRetryCap(root, AnswerService.of().questionOf(ask));
    const target = String(ask.dispatch ?? "");
    if (!target) {
      // 全局问题无可回送的派单，答复写入下一步，工作进程下一轮读取。
      if (TaskStateModel.of().update(root, (s) => {
        s.next_action = text;
      }) === null) {
        return {ok: false, why: "状态写入冲突，答复已记录但下一步未更新", resumed: "", reset};
      }
      LedgerModel.of().recordEvent(root, "ask_answered", {ask: ask.id, text: text.slice(0, 200), by: "supervisor"});
      return {ok: true, why: "", resumed: "", reset};
    }
    // 答复即授权：这条链的重做预算重新计算，后续判定才会实际执行，而非降级为静默放弃。
    const answered = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === target);
    MqService.of().resetTriageChain(
      answered ? PrerequisitesRules.of().lineageOf(answered) : target,
    );
    // 监工自身的答复不是用户要求：派单已由用户结束时不予重开，如实说明未送达。
    const sent = AnswerService.of().resumeDispatch({root, id: target, text, askId: String(ask.id), grant: REOPEN_GRANT.supervisor});
    if (!sent.resumed) {
      LedgerModel.of().recordEvent(root, "answer_dropped", {
        ask: ask.id,
        dispatch: target,
        reason: sent.refused || "missing",
        by: "supervisor",
      });
      return {
        ok: false,
        why: `答复未送达：派单 ${target} 已结束（${sent.refused || "记录不存在"}），监工不自行重开`,
        resumed: "",
        reset,
      };
    }
    LedgerModel.of().recordEvent(root, "ask_answered", {
      ask: ask.id,
      text: text.slice(0, 200),
      by: "supervisor",
      dispatch: sent.resumed,
      reopened: sent.resumed !== target,
    });
    return {ok: true, why: "", resumed: sent.resumed, reset};
  }

  // 保存已作答的答复，由调度轮次调用。判定过程在后台串行执行：同一时刻只处理一批，
  // 避免两轮调度同时为同一答复判定结论。返回的 Promise 供调用方决定是否等待；调度轮次不等待。
  applyPending(root: string, out: (s: string) => void): Promise<void> {
    const busy = AnswerService.of().running;
    if (busy) return busy;
    const items = AskAnswerRules.of().pendingOf(InboxModel.of().readInbox(root).rows);
    if (items.length === 0) return Promise.resolve();
    const run = (async () => {
      for (const item of items) {
        try {
          await AnswerService.of().applyOne(root, item, out);
        } catch (err) {
          out(`[监工] 答复落地失败（问${item.qid}）：${String((err as Error)?.message ?? err).slice(0, 120)}`);
        }
      }
    })();
    AnswerService.of().running = run;
    void run.finally(() => {
      AnswerService.of().running = null;
    });
    return run;
  }

  // 一条答复的落地：核对归属、定结论、写结论、执行。
  private async applyOne(root: string, item: PendingAnswer, out: (s: string) => void): Promise<void> {
    const located = AnswerService.of().locateAnswer(root, item);
    if ("refusal" in located) {
      AnswerService.of().drop(root, item, located.refusal, out);
      return;
    }
    const {ask, target, dispatch} = located;
    const verdict = await AnswerService.of().judgeWithin(root, ask, item, dispatch);
    if (verdict.fallback) {
      LedgerModel.of().recordEvent(root, "answer_fallback", {
        ask: item.qid,
        dispatch: target,
        error: String(verdict.error ?? "").slice(0, 300),
      });
      out(`[监工] 答复判定不可用（问${item.qid}）：${String(verdict.error ?? "无判定通道").slice(0, 80)}，按指令送达`);
    }
    const outcome = AnswerService.of().decideOutcome(ask, verdict);
    /*
     * 判定期间派单可能已被用户取消或暂停。答复写在终结之前，说明用户当时尚未看到该派单结束，
     * 不能据此重开；写在终结之后，属于用户在终结后提出的要求，交由授权规则放行。
     */
    const ended = target ? DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === target) : undefined;
    const blocked = ReopenRules.of().blockedByUser(ended);
    if (blocked && ReopenRules.of().answerBeforeEnd(item.at, String(ended?.done_at ?? ""))) {
      if (!InboxModel.of().markAnswerOutcome(root, item.qid, ANSWER_OUTCOME.discard, item.text)) return;
      LedgerModel.of().recordEvent(root, "answer_dropped", {
        ask: item.qid,
        dispatch: target,
        reason: blocked,
        by: item.by,
      });
      out(`[监工] 用户答复（问${item.qid}）不作处理：派单 ${target} 已于答复之前结束（${blocked === "user_canceled" ? "用户取消" : "用户暂停"}）`);
      return;
    }
    /*
     * 先写结论再执行：动作会开进程、结派单，中途崩溃后重放会被执行两次。
     * 写入了结论的答复不再进入判定。
     */
    if (!InboxModel.of().markAnswerOutcome(root, item.qid, outcome, item.text)) return;
    LedgerModel.of().recordEvent(root, "answer_judged", {
      ask: item.qid,
      dispatch: target,
      outcome,
      why: String(verdict.why ?? "").slice(0, 200),
      fallback: verdict.fallback === true,
    });
    AnswerService.of().land(root, {ask, item, outcome, verdict}, out);
  }

  /**
   * 核对答复归属：依次检查问题记录、问题状态和所属派单。归属核对必须先于判定；
   * 答复已无投递对象时，判定结论缺少依据，还可能生成新的追问。
   */
  private locateAnswer(
    root: string,
    item: PendingAnswer,
  ): { ask: InboxRecord; target: string; dispatch: Dispatch | undefined } | { refusal: { reason: string; dispatch: string } } {
    const ask = InboxModel.of().readInbox(root).rows.find((r) => r.type === "ask" && String(r.id) === item.qid);
    if (!ask) return {refusal: {reason: "ask_missing", dispatch: ""}};
    const target = String(ask.dispatch ?? "");
    // 问题已关闭（派单终结、任务清空或历史失效），不再接受答复。
    if (String(ask.status) === INBOX_STATUS.superseded) return {refusal: {reason: "ask_closed", dispatch: target}};
    const dispatch = target ? DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === target) : undefined;
    // 派单已清空或归档，答复没有投递对象。
    if (target && !dispatch) return {refusal: {reason: "dispatch_missing", dispatch: target}};
    return {ask, target, dispatch};
  }

  /**
   * 判定单条答复并限制总耗时。超时后按判定不可用进入兜底路径：优先将答复作为指令送达，
   * 避免落地流程一直等待。
   */
  private async judgeWithin(
    root: string,
    ask: InboxRecord,
    item: PendingAnswer,
    dispatch: Dispatch | undefined,
  ): Promise<AnswerVerdict> {
    const target = String(ask.dispatch ?? "");
    const input: AnswerJudgementInput = {
      root,
      question: String(ask.text ?? ""),
      kind: String(ask.kind ?? "question"),
      options: Array.isArray(ask.options) ? ask.options.map((x) => String(x)) : [],
      answer: item.text,
      choice: item.choice,
      dispatch: target,
      dispatchState: String(dispatch?.status ?? ""),
      workerAlive: target ? AnswerService.of().workerAlive(root, target) : false,
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<AnswerVerdict>((resolve) => {
      timer = setTimeout(() => {
        resolve({outcome: null, why: "", fallback: true, error: `判定超时（${JUDGE_TIMEOUT_MS / 1000} 秒）`});
      }, JUDGE_TIMEOUT_MS);
      timer.unref();
    });
    try {
      return await Promise.race([TriageService.of().judgeAnswer(input), expired]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // 作废无投递对象的答复：写入结论、解除挂起并记录原因，避免后续落地流程重复处理。
  private drop(
    root: string,
    item: PendingAnswer,
    refusal: { reason: string; dispatch: string },
    out: (s: string) => void,
  ): void {
    if (!InboxModel.of().markAnswerOutcome(root, item.qid, ANSWER_OUTCOME.discard, item.text)) return;
    AskHoldService.of().release(root, item.qid);
    LedgerModel.of().recordEvent(root, "answer_dropped", {
      ask: item.qid,
      dispatch: refusal.dispatch,
      reason: refusal.reason,
      by: item.by,
    });
    out(`[监工] 答复（问${item.qid}）不再处理：${AnswerService.of().dropReasonText(refusal.reason)}`);
  }

  // 作废原因的中文说明；未知原因原样返回，便于识别新增分支。
  private dropReasonText(reason: string): string {
    if (reason === "ask_missing") return "问题已不在收件箱";
    if (reason === "ask_closed") return "问题已关闭";
    if (reason === "dispatch_missing") return "所属派单已不在记录中";
    return reason;
  }

  // 结论归一：追问到上限、或模型未产出结论时，按指令送达——答复必须归入一种结论。
  private decideOutcome(ask: InboxRecord, verdict: AnswerVerdict): AnswerOutcome {
    const outcome = verdict.outcome ?? ANSWER_OUTCOME.instruct;
    if (outcome !== ANSWER_OUTCOME.wait) return outcome;
    const round = Number(ask.wait_round ?? 0);
    if (AskAnswerRules.of().canWait(round) && verdict.ask?.question) return ANSWER_OUTCOME.wait;
    return ANSWER_OUTCOME.instruct;
  }

  // 执行结论：结束派单、送达工作进程、或再问一句。
  private land(root: string, plan: Landing, out: (s: string) => void): void {
    // 结论已定，本次提问带来的挂起到此解除；再问的情形由新问题重新挂起该任务。
    AskHoldService.of().release(root, String(plan.ask.id), `答复 问${plan.ask.id}`, {silentOwnWake: true});
    if (plan.outcome === ANSWER_OUTCOME.discard) AnswerService.of().discard(root, plan, out);
    else if (plan.outcome === ANSWER_OUTCOME.wait && plan.verdict.ask) AnswerService.of().askAgain(root, plan, out);
    else AnswerService.of().deliver(root, plan, out);
  }

  // 放弃：结束该派单并不再重派。全局问题无派单可结束，只把答复写进下一步。
  private discard(root: string, plan: Landing, out: (s: string) => void): void {
    const {ask, item} = plan;
    const target = String(ask.dispatch ?? "");
    if (!target) {
      AnswerService.of().writeNext(root, item.text);
      out(`[监工] 用户答复（问${ask.id}）：${item.text.replace(/\s+/g, " ").slice(0, 60)}，已写入下一步`);
      return;
    }
    const res = TakeoverService.of().cancelTask(root, target, {
      reason: `用户放弃：${item.text.replace(/\s+/g, " ").slice(0, 120)}`,
      by: "user",
    });
    out(
      res
        ? `[监工] 用户放弃 ${target}：已结束${res.killed ? "并停止进程" : ""}${res.held ? "，分片已冻结" : ""}，不再重派`
        : `[监工] 用户放弃 ${target}：该派单已有结局，不再重派`,
    );
  }

  // 转发工作进程：答复作为要求送达，派单继续执行。
  private deliver(root: string, plan: Landing, out: (s: string) => void): void {
    const {ask, item} = plan;
    const target = String(ask.dispatch ?? "");
    const reset = AnswerService.of().resetRetryCap(root, AnswerService.of().questionOf(ask));
    if (!target) {
      AnswerService.of().writeNext(root, item.text);
      out(`[监工] 用户答复（问${ask.id}）已写入下一步：${item.text.replace(/\s+/g, " ").slice(0, 60)}`);
      return;
    }
    const answered = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === target);
    MqService.of().resetTriageChain(
      answered ? PrerequisitesRules.of().lineageOf(answered) : target,
    );
    // 答复由用户发起，属用户要求：派单由用户本人结束时同样放行，由授权规则区分监工自动路径。
    const sent = AnswerService.of().resumeDispatch({root, id: target, text: item.text, askId: String(ask.id), grant: REOPEN_GRANT.user});
    if (!sent.resumed) {
      // 判定期间派单被结掉或删除：答复无处可送，留下记录说明，不装作已送达。
      out(`[监工] 用户答复（问${ask.id}）未送达：${AnswerService.of().refusalReason(String(target), sent.refused)}`);
      return;
    }
    out(
      sent.resumed !== target
        ? `[监工] 用户答复（问${ask.id}）已送达：原派单 ${target} 已结束，重开 ${sent.resumed} 继续执行`
        : `[监工] 用户答复（问${ask.id}）已作为要求送达 ${target}${reset ? `，分片 ${reset} 的重派计数已清零` : ""}`,
    );
  }

  // 未送达的说明：区分“派单已不在记录中”与“用户阻断态按规则不允许重开”。
  private refusalReason(dispatch: string, refused: ReopenRefusal | ""): string {
    if (refused === "user_canceled") {
      return `派单 ${dispatch} 已由用户取消，监工不自行重开；如仍需执行，请用 amend 或 redo 指明`;
    }
    if (refused === "user_paused") {
      return `派单 ${dispatch} 处于用户暂停状态，答复不解除暂停；如需继续，请先唤醒该派单`;
    }
    if (refused === "delivered") return `派单 ${dispatch} 已交付，答复不触发重开；如需重做，请用 redo 指明`;
    if (refused === "lock_busy") return `派单 ${dispatch} 取号进行中，本轮未重开，下一轮再试`;
    if (refused === "in_flight") return `派单 ${dispatch} 正在执行，答复应投递到该派单而非重开`;
    return `派单 ${dispatch} 已不在记录中`;
  }

  // 再问一句：新问题沿用本派单，追问轮次 +1；答复到达前该任务仍保持挂起。
  private askAgain(root: string, plan: Landing, out: (s: string) => void): void {
    const {ask, item, verdict} = plan;
    const target = String(ask.dispatch ?? "");
    const askedQuestion = verdict.ask?.question ?? "";
    const options = (verdict.ask?.options ?? []).map((x) => String(x).trim()).filter(Boolean).slice(0, 4);
    const round = Number(ask.wait_round ?? 0) + 1;
    const id = InboxModel.of().appendAsk(root, {
      question: askedQuestion,
      detail: [
        `上一问：${AnswerService.of().questionOf(ask).slice(0, 200)}`,
        `用户答复：${item.text.replace(/\s+/g, " ").slice(0, 300)}`,
        `监工判断：${verdict.why || "答复尚无法确定下一步"}`,
      ].join("\n"),
      ...(options.length >= 2 ? {kind: "choice" as const, options} : {}),
      allowNote: true,
      ...(ask.shard ? {shard: String(ask.shard)} : {}),
      ...(target ? {dispatch: target} : {}),
      by: "supervisor",
      waitRound: round,
    });
    if (target && !AnswerService.of().workerAlive(root, target)) {
      AskHoldService.of().holdWaitingDispatch(root, target, id);
    }
    LedgerModel.of().recordEvent(root, "answer_asked_again", {ask: ask.id, next: id, dispatch: target, round});
    out(`[监工] 答复尚无法确定下一步，再问一句（问${id}）：${askedQuestion.replace(/\s+/g, " ").slice(0, 60)}`);
  }

  // 全局问题无派单可送，答复写进下一步，工作进程下一轮读取。
  private writeNext(root: string, text: string): boolean {
    return TaskStateModel.of().update(root, (s) => {
      s.next_action = text;
    }) !== null;
  }
}
