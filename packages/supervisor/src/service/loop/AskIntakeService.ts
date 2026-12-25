/**
 * 工作进程提问的受理：先由监工判定，能答复就直接答复，无法判断时才转用户。
 *
 * 只决定一条问题由谁回答，不另造答复机制：答复仍由 {@link AnswerService} 送达派单并恢复执行，
 * 转用户只改受理方，问题、归属与答复路径均不变。
 */

import {BrainService} from "../judge/BrainService";
import {AnswerService} from "./AnswerService";
import {AskHoldService} from "./AskHoldService";
import {InboxModel, type InboxRecord} from "../../model/dispatch/InboxModel";
import {DispatchReadsModel, type Dispatch} from "../../model/record/DispatchReadsModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {MqService} from "./MqService";
import {TextUtils} from "../../kernel/util/TextUtils";


// 答复会作为一条投递记录送达工作进程，过长会占用工作进程的正文。
const ANSWER_MAX_CHARS = 2000;

// 单次判定上限：工作进程的 ask 命令同步等待受理，超过上限仍无结论就转用户并放行退出挂起。
const DECIDE_TIMEOUT_MS = 90_000;


export class AskIntakeService {
  private static instance: AskIntakeService | null = null;

  static of(): AskIntakeService {
    return (AskIntakeService.instance ??= new AskIntakeService());
  }

  // 上一批受理是否仍在进行：判定通道要几十秒，不能让调度轮次停下来等待判定结果。
  private running = false;

  /**
   * 受理当前所有等监工处理的问题。
   *
   * 判定在后台串行进行：一轮调度不等判定结果，否则心跳与收割会一并受阻；
   * 同一时刻只运行一批，配合受理标记，避免重复判定同一问题。
   */
  intake(root: string, out: (s: string) => void): void {
    if (AskIntakeService.of().running) return;
    const asks = InboxModel.of().openInboxAsks(root).filter((q) => q.to === "supervisor");
    if (asks.length === 0) return;
    AskIntakeService.of().running = true;
    void (async () => {
      for (const ask of asks) {
        try {
          await AskIntakeService.of().handleOne(root, ask, out);
        } catch (err) {
          AskIntakeService.of().escalate(root, ask, `受理提问时出错：${TextUtils.errText(err)}`, out);
        }
      }
    })().finally(() => {
      AskIntakeService.of().running = false;
    });
  }

  private async handleOne(root: string, ask: InboxRecord, out: (s: string) => void): Promise<void> {
    const dispatches = DispatchReadsModel.of().readDispatches(root);
    const d = dispatches.find((x) => String(x.id) === String(ask.dispatch ?? ""));
    if (!d) {
      AskIntakeService.of().escalate(root, ask, "这条问题没有对应的派单，监工无从判断", out, true);
      return;
    }
    if (ask.intake_at) {
      AskIntakeService.of().escalate(root, ask, "监工上一轮受理未给出结论", out, true);
      return;
    }
    // 先落受理标记：同一问题不重复调用判定通道，标记与判定之间进程退出也不会变成无人接手。
    if (!InboxModel.of().markAskIntake(root, ask.id, new Date().toISOString())) return;

    const r = await BrainService.of().decide({
      root,
      question: "工作进程因本派单受阻而提出问题，监工应如何处理？",
      facts: AskIntakeService.of().factsOf(root, ask, d),
      actions: [
        {
          name: "answer",
          desc: "能依据派单、送达要求与用户消息给出结论：参数写可直接执行的答复，具体到对象与做法；依据不足时选 escalate",
        },
        {
          name: "escalate",
          desc: "需要用户决定才能继续：权限或凭据、需求取舍、外部信息缺失，或所需事实不在给定材料中。参数写明需要用户决定什么",
        },
      ],
      session: "capitalist-brain-ask",
      dispatchId: d.id,
      timeoutMs: DECIDE_TIMEOUT_MS,
    });

    const first = r.actions[0];
    if (first?.name === "answer") {
      const text = String(first.arg ?? "").trim().slice(0, ANSWER_MAX_CHARS);
      const res = text
        ? AnswerService.of().answerQuestion(root, ask.id, {text, by: "supervisor"})
        : null;
      if (res?.ok) {
        LedgerModel.of().recordEvent(root, "ask_triaged", {
          ask: ask.id,
          dispatch: String(d.id),
          decision: "answer",
          why: String(first.why ?? "").slice(0, 200),
          resumed: res.resumed,
        });
        out(`[监工] 已答复 ${ask.id}（${d.id}）：${text.replace(/\s+/g, " ").slice(0, 80)}`);
        return;
      }
      AskIntakeService.of().escalate(root, ask, `监工答复未送达：${res?.why ?? "答复为空"}`, out);
      return;
    }
    // 未给出答复即转用户：主动弃权、通道不可用或模型未给结论都如此，问题停在监工处只会让派单持续停滞。
    const why =
      first?.name === "escalate"
        ? String(first.arg ?? "").trim() || String(first.why ?? "")
        : r.abstained
          ? `调度层证据不足，转用户裁决：${String(r.abstainWhy ?? "").slice(0, 140)}`
          : r.fallback
            ? `判定通道未给出结论：${String(r.error ?? "").slice(0, 160)}`
            : String(first?.why ?? "监工未给出结论");
    AskIntakeService.of().escalate(root, ask, why, out);
  }

  // 转用户：改受理方并记录监工判断，用户看到同一个问题加一条结论。
  private escalate(
    root: string,
    ask: InboxRecord,
    why: string,
    out: (s: string) => void,
    interrupted = false,
  ): void {
    if (!InboxModel.of().escalateAsk(root, ask.id, why)) return;
    // 转用户即挂起：立即停止本派单的存活进程，不再等待工作进程结束回合；退出回收仅作竞态兜底。
    AskHoldService.of().holdForUserEscalation(root, ask);
    LedgerModel.of().recordEvent(root, "ask_triaged", {
      ask: ask.id,
      dispatch: String(ask.dispatch ?? ""),
      decision: "escalate",
      why: why.slice(0, 200),
      interrupted,
    });
    out(`[监工] 提问 ${ask.id} 转用户：${why.replace(/\s+/g, " ").slice(0, 80)}`);
  }

  /**
   * 判定事实：派单正文、送达过的要求、用户最近的定向消息，以及提问原文。
   *
   * 只给材料不给结论：能答是因为材料里有依据，依据不足时转用户，不猜测。
   */
  private factsOf(root: string, ask: InboxRecord, d: Dispatch): string[] {
    const one = (v: unknown, max: number): string =>
      String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
    const ledger = MqService.of().directiveLedgerFor(root, d);
    const words = MqService.of().userWordsFor(root, d);
    const out = [
      `本派单的原始任务：${one(d.action, 1500) || "（未记录）"}`,
      `派单标题：${one((d as Dispatch & { title?: string }).title, 120) || "（无）"}`,
      `工作进程的提问：${one(ask.text, 800)}`,
    ];
    const context = one(ask.context, 800);
    if (context) out.push(`提问背景：${context}`);
    if (ledger.length > 0) {
      out.push("", "【本派单送达过的要求】", ...ledger.map((x) => `  - ${x}`));
    }
    for (const w of words.slice(-4)) out.push(`本派单收到的用户消息：${one(w, 240)}`);
    return out;
  }
}
