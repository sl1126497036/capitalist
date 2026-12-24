/**
 * 裁决应用：将一次裁决落成派单的结局、记录与后续动作。
 */

import {DispatchPatchModel} from "../../model/dispatch/DispatchPatchModel";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {Lang} from "../../kernel/Lang";
import {TakeoverService} from "./TakeoverService";
import {WrapUpService} from "./WrapUpService";
import {TextUtils} from "../../kernel/util/TextUtils";
import {InboxModel} from "../../model/dispatch/InboxModel";
import type {MqMessage} from "../../model/dispatch/MqModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {LedgerModel} from "../../model/record/LedgerModel";
import {inbox as inboxLoc} from "../../model/record/PathLayoutModel";
import {PauseModel, PauseFile} from "../../model/record/PauseModel";


import {WorkersModel} from "../../model/record/WorkersModel";
import {DispatchReadsModel, Dispatch} from "../../model/record/DispatchReadsModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {DispatchWriteModel} from "../../model/dispatch/DispatchWriteModel";


import type {TaskState} from "../../kernel/Types";
import {TriageService, type TriageVerdict} from "../judge/TriageService";
import {ReopenDispatchService} from "../ReopenDispatchService";
import {REOPEN_GRANT, ReopenRules} from "../../domain/dispatch/ReopenRules";
import {BlockerPromptService} from "../worker/prompts/BlockerPromptService";
import {ActionLogService} from "./actions/shared/ActionLogService";
import type {DispatchEx} from "./actions/Types";
import {DirectivesService} from "./DirectivesService";
import {MqService, LIMITS} from "./MqService";


// 暂停标记的类型、路径与读取实现在 `PauseModel`，此处仅对外转发。

// 进行中派单：已派出但尚未结束。
export const LIVE_DISPATCH_STATUS: ReadonlySet<string> = new Set([
  DISPATCH_STATUS.open,
  DISPATCH_STATUS.claimed,
  DISPATCH_STATUS.reported,
  DISPATCH_STATUS.review,
]);

export class VerdictService {
  private static instance: VerdictService | null = null;

  static of(): VerdictService {
    return (VerdictService.instance ??= new VerdictService());
  }

  // 判定通道不可用时：done 申报按现状结束并在 note 注明未经复核，失败申报仍按 retry 处理。
  private applyFallbackVerdict(root: string, msg: MqMessage, verdict: TriageVerdict): void {
    /*
     * 判定通道不可用时，done 申报按现状结束并在 note 注明未经复核；失败申报仍按 retry 处理。
     */
    const target = msg.dispatch ? DispatchReadsModel.of().readDispatches(root).find((x) => x.id === msg.dispatch) : undefined;
    const kind = String(msg.kind ?? "");
    if (kind === "done" && target && target.status === DISPATCH_STATUS.reported) {
      const rawNote = String((target as Dispatch & { review_note?: string }).review_note ?? "").trim();
      const why = verdict.error
        ? `判定通道不可用（${verdict.error.slice(0, 160)}），未经 AI 复核，按现状结束`
        : "判定通道不可用，未经 AI 复核，按现状结束";
      const merged = rawNote ? `${rawNote}\n\n（${why}）` : why;
      if (DispatchWriteModel.of().settle(root, target.id, DISPATCH_STATUS.done, {note: merged})) {
        LedgerModel.of().recordEvent(root, "dispatch_done_unreviewed", {
          dispatch: target.id,
          shard: target.shard ?? "",
          worker: target.worker ?? "",
          msg: msg.id,
          error: verdict.error ?? "",
        });
        ActionLogService.of().detail(`[监工] 判定通道异常，${target.id} 按现状结束（注明未经复核）：${String(verdict.error ?? "").slice(0, 90)}`);
        return;
      }
    }
    ActionLogService.of().detail("[监工] 判定通道异常，本条不执行任何动作（只记录）");
    return;
  }

  // 防止死循环的第一道闸：同一派生链 requeue/reject 最多 2 次，超限降级为 escalate 并登记 ask。
  private redoGateStop(root: string, msg: MqMessage, verdict: TriageVerdict, chainKey: string): boolean {
    /*
     * 仅统计让这条派单重新运行的结论。accept 这类给出结局的判定不计入预算，
     * 否则同一链上若连续收到多条消息，会先耗尽预算，导致后续的 accept 也被降级为人工裁决。
     */
    if (verdict.decision !== "requeue" && verdict.decision !== "reject") return false;
    const done = MqService.of().bumpTriageRedo(chainKey);
    if (done > LIMITS.triageRedoLimit) {
      LedgerModel.of().recordEvent(root, "triage_downgraded", {
        chain: chainKey,
        msg: msg.id,
        from: verdict.decision,
        reason: `同一件事已被判定重做 ${done - 1} 次，仍未见效`,
        why: verdict.why,
      });
      ActionLogService.of().detail(
        Lang.of().t(
          `[supervisor] verdict ${verdict.decision} repeated ${done - 1} times (chain ${chainKey}); downgraded to a user decision; redoing it would repeat the same failure`,
          `[监工] 判定 ${verdict.decision} 已重复 ${done - 1} 次（链 ${chainKey}），降级为人工裁决。继续重做只会重复同一个失败`,
        ),
      );
      if (MqService.of().markTriageEscalated(chainKey)) {
        /*
         * 问句与选项交由调度层拟定：代码固定的选项答不准（“放弃”归入哪一种结论由监工再解析），
         * 而触发点在同步段、无法等待模型，只登记事由，由下一轮补出问句。
         */
        TriageService.of().recordAskPending(root, {
          key: `redo:${chainKey}`,
          cause: "redo-gate",
          summary: `【反复重做无效】${String(msg.text ?? "").slice(0, 160)}`,
          facts: [
            `同一事项已重做 ${done - 1} 次仍不见效（链 ${chainKey}）`,
            `最后一次判定的理由：${verdict.why}`,
            `原报告：${String(msg.text ?? "").replace(/\s+/g, " ").slice(0, 300)}`,
          ],
          ...(msg.dispatch ? {dispatch: String(msg.dispatch)} : {}),
          ...(msg.shard ? {shard: msg.shard} : {}),
        });
      }
      return true;
    }
    return false;
  }

  // 防止死循环的第二道闸：同一条链只登记一条转人工 ask。转人工的 ask 仅作去重条件，不是裁决的过滤器：
  // 要拦的是“再登记一条 ask”，给出结局的结论照常继续；人工答复后由 `resetTriageChain` 清零。
  private escalateAlreadyAsked(chainKey: string): boolean {
    if (!MqService.of().triageEscalatedOf(chainKey)) return false;
    ActionLogService.of().detail(`[监工] 这条链（${chainKey}）已经转人工裁决过，不重复登记 ask`);
    return true;
  }

  /**
   * 等裁决期间收到的答复。由 {@link handleNudge} 挂在派单上，裁决落地时取出交回；
   * 空串表示这段窗口里没有答复。
   */
  private pendingReply(d: Dispatch | undefined): string {
    return String(d?.pending_reply ?? "").trim();
  }

  // nudge 未附说明文字时不推断意图，直接跳过。
  private handleNudge(root: string, msg: MqMessage, verdict: TriageVerdict): void {
    const text = String(verdict.say ?? "").trim();
    if (!text) {
      ActionLogService.of().detail("[监工] 判定 nudge 未附说明文字，跳过（不推断意图）");
      return;
    }
    // nudge 定向写入 target 与 lineage：重派后的同派生链的新派单仍能领取，其他派单无法领取。
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === msg.dispatch);
    const lineage = String((d as { lineage?: string } | undefined)?.lineage ?? d?.id ?? "");
    const st = String(d?.status ?? "");
    /*
     * 已上报等裁决的派单：工作进程阻塞在 `capitalist report` 的等待循环里，只读裁决结果、
     * 不再领取指令。这时写进插话队列的答复没有投递点，结案后会按「无处投递」丢弃，界面却
     * 还写着「已转告工作进程」。答复改挂到派单上，随裁决一并交回（见 acceptVerdict）。
     */
    if (d && (st === DISPATCH_STATUS.reported || st === DISPATCH_STATUS.review)) {
      DispatchPatchModel.of().patchDispatch(root, d.id, {pending_reply: text});
      LedgerModel.of().recordEvent(root, "mq_nudge_folded", {
        msg: msg.id,
        dispatch: d.id,
        say: text.slice(0, 200),
      });
      ActionLogService.of().detail(`[监工] ${d.id} 已上报等裁决，答复并入裁决：${text.slice(0, 80)}`);
      return;
    }
    /*
     * 已终结的派单没有进程可收：写入队列只会在下一轮被判未送达，还会在会话里留下一条
     * 「已转告工作进程」的假答复。记下未送达原因即可。
     */
    if (d && DispatchStatusModel.of().isTerminal(st)) {
      LedgerModel.of().recordEvent(root, "mq_nudge_undeliverable", {
        msg: msg.id,
        dispatch: d.id,
        status: st,
        say: text.slice(0, 200),
      });
      ActionLogService.of().detail(`[监工] ${d.id} 已终结（${st}），答复无处投递：${text.slice(0, 80)}`);
      return;
    }
    DirectivesService.of().appendDirective(root, {
      text,
      shard: d?.shard ?? (msg.shard || null),
      ...(lineage ? {lineage} : {}),
      ...(msg.dispatch ? {target: String(msg.dispatch)} : {}),
      via: "capitalist",
      audience: "worker",
    });
    LedgerModel.of().recordEvent(root, "mq_nudge", {
      msg: msg.id,
      dispatch: String(msg.dispatch ?? ""),
      say: text.slice(0, 200),
    });
    ActionLogService.of().detail(`[监工] 已向 ${msg.dispatch || "工作进程"} 送达纠正说明：${text.slice(0, 80)}`);
  }

  // requeue：将进行中派单结为 failed，待退避后按新规则重派。
  private requeueDispatch(root: string, msg: MqMessage, verdict: TriageVerdict): void {
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === msg.dispatch);
    if (d && (d.status === DISPATCH_STATUS.claimed || d.status === DISPATCH_STATUS.open)) {
      DispatchWriteModel.of().settle(root, d.id, DISPATCH_STATUS.failed, {note: `监工判定重开：${verdict.why}`.slice(0, 200)});
      ActionLogService.of().detail(Lang.of().t(`[supervisor] closed ${d.id} as failed per the verdict; re-dispatched with the new wording after backoff`, `[监工] 按判定将 ${d.id} 结为 failed，等退避后按新规则重派`));
    }
    return;
  }

  // pause_shard：仅暂停该分片；无分片归属时无法按片暂停，转为人工裁决。
  private pauseShardOf(root: string, msg: MqMessage, verdict: TriageVerdict): void {
    if (!msg.shard) {
      ActionLogService.of().detail(Lang.of().t("[supervisor] pause verdict has no shard to stop; handled as escalate", "[监工] 判定暂停但这条申报无分片归属，无法只停一片，按 escalate 处理"));
      InboxModel.of().appendAsk(root, {
        question: `【${msg.kind}】${String(msg.text).slice(0, 300)}`,
        detail: verdict.why,
        kind: "question",
        shard: "",
        ...(msg.dispatch ? {dispatch: String(msg.dispatch)} : {}),
        by: "supervisor",
      });
      return;
    }
    TakeoverService.of().takeoverShard(root, {
      shard: msg.shard,
      reason: `监工判定暂停：${verdict.why}`,
      by: "supervisor"
    });
    ActionLogService.of().detail(Lang.of().t(`[supervisor] shard ${msg.shard} paused (manual takeover); reason: ${verdict.why}`, `[监工] 分片 ${msg.shard} 已暂停（人工接管态），原因：${verdict.why}`));
    return;
  }

  // escalate：登记监工拟定的问句，并将报完成的派单挂起以等待用户决策。
  private escalateVerdict(root: string, msg: MqMessage, verdict: TriageVerdict): void {
    const ask = verdict.ask;
    const question = String(ask?.question ?? "").trim();
    const options = (ask?.options ?? []).filter((x) => String(x).trim() !== "").slice(0, 4);
    if (question) {
      InboxModel.of().appendAsk(root, {
        question,
        detail: `【${msg.kind}】${String(msg.text ?? "").slice(0, 300)}\n来自 ${msg.from || "?"}｜监工判断：${verdict.why}`,
        ...(options.length >= 2 ? {kind: "choice" as const, options} : {}),
        allowNote: true,
        shard: msg.shard,
        ...(msg.dispatch ? {dispatch: String(msg.dispatch)} : {}),
        by: "supervisor",
      });
    } else {
      /*
       * 判定未产出问句：先登记事由，由下一轮补出问句与选项。
       * 只写事由不自行拟定问句——问句要看用户决定什么，代码无法替代。
       */
      TriageService.of().recordAskPending(root, {
        key: `escalate:${msg.id}`,
        cause: "escalate",
        summary: `【${msg.kind}】${String(msg.text ?? "").slice(0, 160)}`,
        facts: [
          `工作进程的申报（${msg.kind}）：${String(msg.text ?? "").replace(/\s+/g, " ").slice(0, 400)}`,
          `来自 ${msg.from || "?"}｜监工判断：${verdict.why}`,
        ],
        ...(msg.dispatch ? {dispatch: String(msg.dispatch)} : {}),
        ...(msg.shard ? {shard: msg.shard} : {}),
      });
    }
    /*
     * 报完成的派单转人工时挂起，不再自动重派：继续执行同一任务只会重复同一结论，
     * 而任务本身要求用户先决定（权限、规则、外部依赖）。挂起后占用所属分片，
     * 不会补出新派单；用户答复后可在看板唤醒，或执行 capitalist wake --user。
     */
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === msg.dispatch);
    if (d && (d.status === DISPATCH_STATUS.reported || d.status === DISPATCH_STATUS.review)) {
      const reason = `等用户决策：${verdict.why}`.slice(0, 160);
      /*
       * 用户本人按下的暂停不被监工改写：`paused_by` 记的是“谁让该派单暂停的”，
       * 转人工只是追加原因，解除与否仍由用户决定。
       */
      const byUser = String(d.paused_by ?? "") === "user";
      DispatchPatchModel.of().patchDispatch(root, d.id, {
        status: DISPATCH_STATUS.open,
        paused_at: d.paused_at ?? new Date().toISOString(),
        ...(byUser ? {} : {paused_by: "supervisor"}),
        paused_reason: reason,
        // 来源记为等用户决策：恢复调度不应把该派单放回队列，否则下一轮会重复同一结论。
        paused_scope: "user",
        note: reason,
      } as Partial<Dispatch>);
      ActionLogService.of().detail(Lang.of().t(`[supervisor] escalated to the user: ${d.id}; ${verdict.why.slice(0, 120)}`, `[监工] ${d.id} 已转用户决策：${verdict.why.slice(0, 120)}`));
    }
    ActionLogService.of().detail(`[监工] 已转人工裁决（${msg.kind}）`);
    return;
  }

  // reject：原进程存活时就地退回，已退出时新建派单并携带打回结论继续处理。
  private rejectReport(root: string, msg: MqMessage, verdict: TriageVerdict): void {
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === msg.dispatch);
    if (!d) return;
    /*
     * 原进程存活时写一次性答复就地退回，派单保持 reported、不触发重派；
     * capitalist report 阻塞等待这条答复，读到后带原因继续修改。
     */
    const w = d.worker ? WorkersModel.of().loadWorker(root, d.worker) : null;
    const aliveNow = Boolean(w && w.pid > 0 && ProcessStore.of().pidAlive(w.pid));
    if (aliveNow) {
      // 等裁决期间收到的答复随打回结论一并交回，工作进程只读这一处。
      const reply = VerdictService.of().pendingReply(d);
      const why = `${verdict.why}${reply ? `\n答复工作进程：${reply}` : ""}`;
      JsonFileUtils.of().writeJson(inboxLoc.reject(root, d.id), {
        at: new Date().toISOString(),
        why,
        by: "supervisor",
      });
      // 打回结论单独落到 reject_note：review_note 会被下一次申报覆盖，重派验收段只认 reject_note。
      DispatchPatchModel.of().patchDispatch(root, d.id, {
        reject_note: why.slice(0, 400),
        ...(reply ? {pending_reply: undefined} : {}),
      });
      LedgerModel.of().recordEvent(root, "review_rejected_inline", {
        dispatch: d.id,
        worker: d.worker ?? "",
        why: why.slice(0, 200),
      });
      ActionLogService.of().detail(`[监工] 报告打回 ${d.id}：原进程仍在，报告就地退回继续修改（不重派）`);
      return;
    }
    /*
     * 原进程已退出：新建派单，让工作进程携带打回结论继续处理未通过的部分。
     * 结为 failed 会让这条派单停在终态；守卫范围外的派单无人重派，报告里的问题就此无人跟进。
     * 新派单是新一轮派单，派单号 +1，原派单保持原终态。
     */
    const reply = VerdictService.of().pendingReply(d);
    const why = `报告未通过审查：${verdict.why}${reply ? `\n答复工作进程：${reply}` : ""}`.slice(0, 400);
    const reopened = ReopenDispatchService.of().reopenSettledDispatch(root, d.id, why, REOPEN_GRANT.supervisor);
    if (!reopened.ok) {
      ActionLogService.of().detail(
        reopened.reason === "lock_busy"
          ? `[监工] 报告打回 ${d.id}：取号锁被占用，本轮未重开，下一轮再试`
          : `[监工] 报告打回 ${d.id}，但未重开（${reopened.reason}）：该派单已不是可重开的状态`,
      );
      return;
    }
    if (reply) DispatchPatchModel.of().patchDispatch(root, d.id, {pending_reply: undefined});
    // 打回结论写入卡点段：新派单据此确认上一轮未通过的具体项。
    // reject_note 是打回结论的权威字段，供后续补派生成“上次打回的结论”验收段；review_note 仅作流转记录。
    DispatchPatchModel.of().patchDispatch(root, reopened.dispatch.id, {
      retry_context: BlockerPromptService.of().buildSkipBlocker({review_note: why}),
      review_note: why,
      reject_note: why,
    } as Partial<Dispatch>);
    LedgerModel.of().recordEvent(root, "review_rejected_reopened", {
      dispatch: reopened.dispatch.id,
      source: d.id,
      shard: d.shard ?? "",
      worker: d.worker ?? "",
      why: String(verdict.why ?? "").slice(0, 200),
    });
    ActionLogService.of().detail(`[监工] 报告打回 ${d.id}：已开新派单 ${reopened.dispatch.id}，下一轮继续执行未通过的部分`);
    return;
  }

  // accept：裁决通过，将派单结为 done。
  private acceptVerdict(root: string, msg: MqMessage, verdict: TriageVerdict): void {
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === msg.dispatch);
    if (!d) {
      ActionLogService.of().detail(Lang.of().t("[supervisor] verdict accepted, but the dispatch no longer exists (it may have been closed manually)", "[监工] 裁决通过，但该派单已不存在（可能已被手动结束）"));
      return;
    }
    /*
     * 等裁决期间收到的答复（见 handleNudge）随裁决理由交回：那段窗口里工作进程阻塞在
     * report 的等待循环里，不领取指令，裁决是唯一能送达工作进程的通道。理由从 200 字放宽到
     * 400 字，答复不被截掉。
     */
    const reply = VerdictService.of().pendingReply(d);
    const note = `监工裁决通过：${verdict.why}${reply ? `\n答复工作进程：${reply}` : ""}`.slice(0, 400);
    const done = DispatchWriteModel.of().settle(root, d.id, DISPATCH_STATUS.done, {note});
    if (done && reply) {
      DispatchPatchModel.of().patchDispatch(root, d.id, {pending_reply: undefined});
    }
    ActionLogService.of().detail(done ? Lang.of().t(`[supervisor] verdict accepted; ${d.id} closed`, `[监工] 裁决通过，${d.id} 已结束`) : Lang.of().t(`[supervisor] verdict accepted, but ${d.id} is already terminal; nothing changed`, `[监工] 裁决通过，但 ${d.id} 已是终态，未改动`));
    /*
     * `NEXT: review`：这条派单通过后先核对整批目标是否存在缺口，不急于收尾。
     * 复核在后台执行，判定失败仅记录日志，不影响已通过的裁决。
     */
    if (done && String((d as Dispatch).next ?? "") === "review") {
      void WrapUpService.of().reviewRun(root, ActionLogService.of().detail).catch((err) => ActionLogService.of().detail(`[监工] 后续复核失败：${TextUtils.errText(err)}`));
    }
  }

  /*
   * 应用裁决：先经过两道防止死循环的闸门（重做超限降级、同链只登记一条 ask，计数在 `./mq`），再按结论分派。
   * 两道闸均只约束各自针对的那类结论，不能拦在分派之前：拦在分派前会让 accept 这类结论永远无法落到派单上。
   */
  applyVerdict(args: {
    root: string;
    state: TaskState;
    msg: MqMessage;
    verdict: TriageVerdict;
    out: (s: string) => void;
  }): void {
    const {root, msg, verdict} = args;
    /*
     * 申报入队到裁决之间可能隔了一两分钟，期间用户可能已取消或暂停该派单。
     * 目标处于用户阻断态时不再处理：问句、重开、状态改写都会写入一张已结束的派单，
     * 用户答复之后还会把该派单重新拉起。
     */
    const target = msg.dispatch
      ? DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === msg.dispatch)
      : undefined;
    const blocked = ReopenRules.of().blockedByUser(target);
    if (blocked) {
      LedgerModel.of().recordEvent(root, "verdict_dropped", {
        dispatch: String(msg.dispatch ?? ""),
        msg: String(msg.id ?? ""),
        decision: String(verdict.decision ?? ""),
        reason: blocked,
      });
      ActionLogService.of().detail(
        `[监工] 派单 ${msg.dispatch} 已结束（${blocked === "user_canceled" ? "用户取消" : "用户暂停"}），本条申报不再处理`,
      );
      return;
    }
    if (verdict.fallback) return VerdictService.of().applyFallbackVerdict(root, msg, verdict);

    // 派生链：优先取派单的 lineage，再回退到派单号，最后回退到消息号。
    const chainKey = (() => {
      const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === msg.dispatch);
      const de = d as DispatchEx | undefined;
      return String(de?.lineage ?? d?.id ?? msg.dispatch ?? msg.id);
    })();

    if (VerdictService.of().redoGateStop(root, msg, verdict, chainKey)) return;
    if (verdict.decision === "nudge") return VerdictService.of().handleNudge(root, msg, verdict);
    if (verdict.decision === "requeue") return VerdictService.of().requeueDispatch(root, msg, verdict);
    /*
     * 会登记 ask 的两个结论才经过第二道闸：同一链已转人工则不再重复登记。
     * `pause_shard` 仅在无分片可停时才生成一条 ask，从这条路进来，与 escalate 同样去重。
     */
    const asksHuman = verdict.decision === "escalate" || (verdict.decision === "pause_shard" && !msg.shard);
    if (asksHuman) {
      if (VerdictService.of().escalateAlreadyAsked(chainKey)) return;
      MqService.of().markTriageEscalated(chainKey);
    }
    if (verdict.decision === "pause_shard") return VerdictService.of().pauseShardOf(root, msg, verdict);
    if (verdict.decision === "escalate") return VerdictService.of().escalateVerdict(root, msg, verdict);
    if (verdict.decision === "reject") return VerdictService.of().rejectReport(root, msg, verdict);
    if (verdict.decision === "accept") return VerdictService.of().acceptVerdict(root, msg, verdict);
  }
}
