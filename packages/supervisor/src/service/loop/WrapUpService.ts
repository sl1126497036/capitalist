/**
 * 收尾复核：队列清空后核对整批任务是否达成用户的要求，再决定写总结、补派一轮还是向用户提问。
 * 单条派单完成只说明该派单结束；用户的要求分散在几条消息里，遗漏的部分不会失败，也不进总结。
 * 补派走正常派单路径：写一条 `dispatch` 指令，标题取模型给出的 `TITLE` 行。
 */

import {ClockUtils} from "../../kernel/util/ClockUtils";
import {TextUtils} from "../../kernel/util/TextUtils";
import {InboxModel} from "../../model/dispatch/InboxModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {ledger as ledgerLoc} from "../../model/record/PathLayoutModel";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS} from "../../model/record/DispatchStatusModel";
import {AutoGapModel} from "../../model/record/AutoGapModel";
import {WrapUpStateModel, type WrapUpPendingItem, type WrapUpState} from "../../model/record/WrapUpStateModel";
import {WrapUpRules} from "../../model/rules/WrapUpRules";
import {DispatchTitleRules} from "../../domain/dispatch/DispatchTitleRules";
import {TailUtils} from "../../kernel/util/TailUtils";
import {BrainService, type BrainAction} from "../judge/BrainService";
import {DirectService} from "../channel/DirectService";
import {MsgIdModel} from "../../model/message/MsgIdModel";
import {LoopIdsService} from "./actions/shared/LoopIdsService";
import {ActivityService} from "../worker/ActivityService";
import {SummaryService} from "./SummaryService";


// 一轮补派最多建几条派单：模型偶尔会将上千字的说明拆成很多条，超出部分留待下一轮确认。
const MAX_GAP_DISPATCHES = 4;

// 问题选项：确认时据此判断是否补派。
const GAP_CHOICES = Object.freeze(["补派", "不补派"]);


type WrapUpVerdict = "complete" | "gap" | "ask";


interface WrapUpResult {
  verdict: WrapUpVerdict;
  // gap 时为首条补派指令的编号，ask 时为登记的问题编号，complete 时为空。
  target: string;
  // gap 时这一轮补派的派单条数。
  count?: number;
}


// 一条已认领的补派答复：用户的选择、拟补内容，以及答复后写回的补派状态。
export interface GapClaim {
  ask: string;
  // 答复首行，用于记录用户放弃时的原话。
  answer: string;
  // 用户要求继续补派；`false` 表示放弃。
  fill: boolean;
  why: string;
  items: WrapUpPendingItem[];
  // 只清除待确认状态，已补轮次保持原值。
  kept: WrapUpState;
}

export class WrapUpService {
  private static instance: WrapUpService | null = null;

  // 进行中复核：同一任务根同时只执行一次判定，后到的入口复用同一份结果。
  private readonly reviewRuns = new Map<string, Promise<WrapUpResult>>();

  static of(): WrapUpService {
    return (WrapUpService.instance ??= new WrapUpService());
  }

  /**
   * 用户最近的指令原文，压缩成一行一条。
   *
   * 只看用户消息事件；工作进程的申报记录写在同一份记录里，混入会干扰复核。
   */
  recentUserLines(root: string, max = 6): string[] {
    const rows = TailUtils.of().tailJsonRows(ledgerLoc.events(root), Number.POSITIVE_INFINITY, 262_144);
    const out: string[] = [];
    for (let i = rows.length - 1; i >= 0 && out.length < max; i -= 1) {
      const e = rows[i]!;
      if (String(e.event ?? e.kind ?? "") !== "supervisor_chat_ask") continue;
      if (String(e.from ?? "user") !== "user") continue;
      const text = TextUtils.oneLine(String(e.text ?? "").replace(/\[附件\][^\n]*/g, " "));
      if (!text) continue;
      out.push(`- ${ClockUtils.hhmmOf(e.at)} 用户：${TextUtils.clipText(text, 160)}`);
    }
    return out.reverse();
  }

  /** 各条派单的任务说明与结局；说明是复核的比对对象，不能只给标题。 */
  private dispatchLines(root: string, max = 12): string[] {
    const rows = DispatchReadsModel.of().readDispatches(root);
    return rows.slice(-max).map((d) => {
      const label = LoopIdsService.of().dispatchNoLabel(root, d.id) || d.id;
      const action = TextUtils.oneLine(String(d.action ?? ""));
      const why = String(d.note ?? "").trim();
      return `${label}：${TextUtils.clipText(action, 240)} → ${String(d.status ?? "")}${why ? `（${TextUtils.clipText(why, 120)}）` : ""}`;
    });
  }

  /** 复核结论落成动作：补派、登记问题，或维持原样。 */
  private applyVerdict(root: string, verdict: "ask" | "complete", arg: string, why: string): WrapUpResult {
    if (verdict === "ask") {
      // 不写派单与分片：这条问题属于监工自己，只在监工面板回答，工作进程简报不包含该问题。
      const askId = InboxModel.of().appendAsk(root, {
        question: TextUtils.clipText(TextUtils.oneLine(arg), 120),
        detail: why,
        kind: "question",
        by: "supervisor",
      });
      LedgerModel.of().recordEvent(root, "wrapup_asked", {ask: askId, why});
      return {verdict: "ask", target: askId};
    }
    return {verdict: "complete", target: ""};
  }

  /**
   * 将模型给出的 gap 动作整理为一条派单一件事：一次复核可以给多条，每条承担一件事，标题各自独立。
   * 超过上限的部分不建派单，由下一轮复核重新给出，避免一轮建出十几条派单。
   */
  private gapItemsOf(actions: readonly BrainAction[]): WrapUpPendingItem[] {
    const out: WrapUpPendingItem[] = [];
    for (const a of actions) {
      if (a.name !== "gap") continue;
      const action = String(a.arg ?? "").trim();
      if (!action) continue;
      // 标题按统一取值链确定；模型未给出可用标题时采用本场景的占位。
      const title = DispatchTitleRules.of().titleOf({title: String(a.title ?? ""), action}) || "收尾补派";
      out.push({action, title});
      if (out.length >= MAX_GAP_DISPATCHES) break;
    }
    return out;
  }

  /**
   * 缺口的处理方式：已补轮次未达上限时直接补派一轮；达到上限或模式为不补派时先询问用户。
   *
   * 存在未答复的待确认问题时不再提问，缺口留待答复后处理，避免同一批重复弹出确认问题。
   */
  private handleGap(root: string, items: WrapUpPendingItem[], why: string): WrapUpResult {
    const batch = WrapUpService.of().batchKey(root);
    const state = WrapUpStateModel.of().read(root);
    const pending = state.pending;
    if (pending && InboxModel.of().openInboxAsks(root).some((q) => q.id === pending.ask)) {
      return {verdict: "ask", target: pending.ask};
    }
    const autoGap = AutoGapModel.of();
    const route = WrapUpRules.of().gapRoute({
      limit: autoGap.limitOf(autoGap.read(root)),
      filledRounds: state.filled_rounds ?? 0,
      filledBatch: state.filled_batch ?? "",
      batch,
    });
    if (route.mode === "auto") {
      const ids = WrapUpService.of().queueRound(root, items, why);
      if (ids.length > 0) {
        // 轮次随批次累计：新批次判定时从 0 起算，补派成功后才记入。
        const next = {...state, filled_batch: batch, filled_rounds: route.filled + 1};
        WrapUpStateModel.of().save(root, next);
        LedgerModel.of().recordEvent(root, "wrapup_gap_queued", {
          batch,
          rounds: route.filled + 1,
          directives: ids,
          count: ids.length,
          why,
        });
        return {verdict: "gap", target: ids[0]!, count: ids.length};
      }
      // 指令写不进去时退回人工确认：缺口仍在，不能视为已完成。
      LedgerModel.of().recordEvent(root, "wrapup_gap_unfilled", {batch, why, reason: "补派指令写入失败"});
    }
    return WrapUpService.of().askRound(root, items, why, {filled: route.filled, batch, state});
  }

  /**
   * 登记一轮待确认的补派：不建派单、不改派单状态，用户选「补派」后由 {@link landGapAsk} 下发。
   * 问句如实写明已补轮次。
   */
  private askRound(
    root: string,
    items: WrapUpPendingItem[],
    why: string,
    ctx: { filled: number; batch: string; state: WrapUpState },
  ): WrapUpResult {
    const {filled, batch, state} = ctx;
    const askId = InboxModel.of().appendAsk(root, {
      question: filled > 0
        ? `本批任务已自动补派 ${filled} 轮，仍未达到要求。是否继续补派？`
        : "本批任务已结束，但未达到要求。是否补派？",
      detail: WrapUpService.of().askDetail(why, items),
      kind: "confirm",
      options: [...GAP_CHOICES],
      allowNote: true,
      by: "supervisor",
    });
    WrapUpStateModel.of().save(root, {
      ...state,
      pending: {ask: askId, at: new Date().toISOString(), why, items},
    });
    LedgerModel.of().recordEvent(root, "wrapup_gap_asked", {
      ask: askId,
      batch,
      rounds: filled,
      count: items.length,
      why,
    });
    return {verdict: "ask", target: askId};
  }

  // 确认框里的背景：复核理由在前，拟补派的内容在后，逐条列出标题与开头一段正文。
  private askDetail(why: string, items: WrapUpPendingItem[]): string {
    const head = why || "复核未给出具体原因。";
    const lines = items.map(
      (it, i) => `${i + 1}. ${it.title}\n${TextUtils.clipText(TextUtils.oneLine(it.action), 200)}`,
    );
    return [head, "", `拟补派${WrapUpService.of().countText(items.length)}：`, ...lines].join("\n");
  }

  // 数量的中文写法：一条派单、2 条派单。
  private countText(n: number): string {
    return n === 1 ? "一条派单" : `${n} 条派单`;
  }

  /**
   * 下发一轮补派：先在监工会话里留一句说明，再逐条写 `dispatch` 指令，由调度层按正常路径建派单。
   * 指令正文只写标题，完整说明放在参数里，避免同一段长文在消息流里出现两次。
   * @returns 写入成功的指令编号；全部失败时为空数组。
   */
  private queueRound(root: string, items: WrapUpPendingItem[], why: string): string[] {
    if (items.length === 0) return [];
    LedgerModel.of().recordEvent(root, "supervisor_reply", {
      ask: "",
      reply: WrapUpService.of().roundSay(why, items),
      want: "",
      applied: "",
      thread: "",
      from: "supervisor",
      // 这条说明是监工回给用户那条消息的答复：按回复发号，缺号会落成视图块，界面既没有编号也不能引用。
      msg_id: MsgIdModel.of().replyMsgIdOf("supervisor", WrapUpService.of().batchKey(root)),
    });
    const ids: string[] = [];
    for (const it of items) {
      const r = DirectService.of().appendSupervisorDirective(root, {
        text: `补派${WrapUpService.of().countText(1)}：${it.title}`,
        action: "dispatch",
        arg: it.action,
        title: it.title,
        via: "capitalist",
      });
      if (r.ok) ids.push(r.rec.id);
    }
    return ids;
  }

  /*
   * 监工在对话中的说明：由缺口理由与本轮补派内容组成。
   * 理由取自模型 WHY 行；理由与标题可能自带句末标点，先去除尾部标点再由模板补句号，避免连续句号。
   */
  private roundSay(why: string, items: WrapUpPendingItem[]): string {
    const reason = this.trimSentence(why) || "任务未达要求";
    const titles = items.map((x) => this.trimSentence(x.title));
    if (items.length === 1) return `复核发现缺口：${reason}。补派一条派单：${titles[0]!}。`;
    return `复核发现缺口：${reason}。补派 ${items.length} 条派单：${titles.map((t, i) => `${i + 1}. ${t}`).join("；")}。`;
  }

  // 去除文本末尾的句末标点：句号由模板统一补全，模型原文自带时仅保留一处。
  private trimSentence(text: string): string {
    return String(text ?? "").trim().replace(/[。．.!！?？;；…]+$/u, "");
  }

  /** 用户关闭收尾确认问题时，清除对应的待确认轮次，避免同一批缺口再次提问。仅清除待确认状态，不补派任务，也不生成总结。 */
  dropPendingAsk(root: string, askId: string): boolean {
    const state = WrapUpStateModel.of().read(root);
    if (!state.pending || state.pending.ask !== askId) return false;
    const kept: WrapUpState = state.filled_batch
      ? {filled_batch: state.filled_batch, filled_rounds: state.filled_rounds ?? 1}
      : {};
    WrapUpStateModel.of().save(root, kept);
    LedgerModel.of().recordEvent(root, "wrapup_gap_dismissed", {ask: askId});
    return true;
  }

  /**
   * 认领收尾补派答复。本方法只读取状态；不是补派确认答复时返回 `null`。
   * 调用方应先将结论写入答复行，再执行 {@link landGapAsk}，否则答复会停留在“已作答、无结论”状态，下一轮重新进入判定。
   */
  claimGapAsk(root: string, askId: string, input: { choice?: string; text?: string }): GapClaim | null {
    const state = WrapUpStateModel.of().read(root);
    const pending = state.pending;
    if (!pending || pending.ask !== askId) return null;
    // 只认第一行：界面提交的是选项原文，命令行可能带补充说明。
    const answer = String(input.choice || input.text || "").split("\n")[0]?.trim() ?? "";
    return {
      ask: askId,
      answer,
      fill: answer === GAP_CHOICES[0] && pending.items.length > 0,
      why: pending.why,
      items: pending.items,
      // 无论选择哪种答复，都只清除待确认：用户确认的补派不计入自动轮次，已补轮次保持原值。
      kept: state.filled_batch ? {filled_batch: state.filled_batch, filled_rounds: state.filled_rounds ?? 1} : {},
    };
  }

  /**
   * 执行已认领的补派答复：确认补派时按原计划下发一轮，否则按放弃处理并生成总结。
   * 调用前必须已写入答复结论，避免进程中断后落地流程重新判定。
   */
  landGapAsk(root: string, claim: GapClaim): void {
    WrapUpStateModel.of().save(root, claim.kept);
    if (claim.fill) {
      const ids = WrapUpService.of().queueRound(root, claim.items, claim.why);
      LedgerModel.of().recordEvent(root, "wrapup_gap_confirmed", {
        ask: claim.ask,
        directives: ids,
        count: ids.length,
        why: claim.why,
      });
      return;
    }
    LedgerModel.of().recordEvent(root, "wrapup_gap_declined", {ask: claim.ask, answer: claim.answer});
    // 用户选择不补派后结束本轮；总结在后台生成，答复接口先返回。
    void SummaryService.of().summarizeRun(root, () => {
    }).catch((err) => {
      LedgerModel.of().recordEvent(root, "wrapup_summary_failed", {error: TextUtils.errText(err)});
    });
  }

  /**
   * 批次键：最近一条用户消息的消息号；无用户消息（纯命令行派单）时按整个任务根算同一批。
   * 自动补派的轮次按批次累计，不以会被裁决结论覆盖的 `note` 为依据。
   */
  private batchKey(root: string): string {
    const rows = TailUtils.of().tailJsonRows(ledgerLoc.events(root), Number.POSITIVE_INFINITY, 262_144);
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const e = rows[i]!;
      if (String(e.event ?? e.kind ?? "") !== "supervisor_chat_ask") continue;
      if (String(e.from ?? "user") !== "user") continue;
      const id = String(e.msg_id ?? "").trim();
      if (id) return id;
    }
    return "initial";
  }

  /**
   * 这一批是否还在当前会话里：最近一条用户消息早于最后一次换会话，就属于上一代。
   *
   * 换会话表示用户开启新的对话：在空的新会话里复核上一代的旧要求，会产生一条无人询问的说明，
   * 还可能按旧要求再补一条派单。从未换过会话时（命令行派单）照常复核。
   */
  batchInSession(root: string): boolean {
    const rows = TailUtils.of().tailJsonRows(ledgerLoc.events(root), Number.POSITIVE_INFINITY, 262_144);
    let asked = false;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const e = rows[i]!;
      const name = String(e.event ?? e.kind ?? "");
      // 倒序扫描：先遇到换会话，说明其后没有用户消息，这批属于上一代；先遇到用户消息则相反。
      if (name === "chat_session_new") return asked;
      if (name === "supervisor_chat_ask" && String(e.from ?? "user") === "user") asked = true;
    }
    return true;
  }

  /**
   * 队列清空后的复核。判定通道不可用时按完成处理，避免收尾因模型故障而停滞。
   * 两个入口（收尾复核与 `NEXT: review` 裁决后的复核）可能在同一 tick 触发；判定耗时远长于 tick，
   * 按任务根复用进行中结果：每次复核只补一轮，轮次只记一次。
   */
  async reviewRun(root: string, out: (s: string) => void): Promise<WrapUpResult> {
    const inFlight = WrapUpService.of().reviewRuns.get(root);
    if (inFlight) return inFlight;
    const tracked = WrapUpService.of().reviewOnce(root, out).finally(() => {
      WrapUpService.of().reviewRuns.delete(root);
    });
    WrapUpService.of().reviewRuns.set(root, tracked);
    return tracked;
  }

  // 单次复核：上一代批次直接按完成处理；当前批次取事实、发判定，再按结论落成动作。
  private async reviewOnce(root: string, out: (s: string) => void): Promise<WrapUpResult> {
    // 上一代的批次不在这里复核：换过会话即不再回头，判定也不发。
    if (!WrapUpService.of().batchInSession(root)) return {verdict: "complete", target: ""};
    // 复核期间无派单事实可看；登记成动作，状态条才能报告“正在复核”。
    const leave = ActivityService.of().enterSupervisorAction("review");
    try {
      return await WrapUpService.of().reviewCore(root, out);
    } finally {
      leave();
    }
  }

  // 复核本体：取事实、调用判定通道、按结论落成动作。活动登记见 {@link reviewOnce}。
  private async reviewCore(root: string, out: (s: string) => void): Promise<WrapUpResult> {
    const users = WrapUpService.of().recentUserLines(root);
    const dispatches = WrapUpService.of().dispatchLines(root);
    const r = await BrainService.of().decide({
      root,
      question: "这批派单是否已经完成用户的要求？核对用户提出的每一项，找出无派单承担的部分。",
      facts: [
        ...(users.length ? ["用户最近的指令：", ...users] : ["用户最近的指令：记录中无可读的指令"]),
        "派单结局：",
        ...(dispatches.length ? dispatches : ["（无派单）"]),
      ],
      actions: [
        {
          name: "complete",
          desc: "已完成：用户的每一项要求均有派单承担且已结束，无缺口",
        },
        {
          name: "gap",
          desc:
            "有缺口：存在用户要求但无任何派单承担的部分。一条 gap 对应一条派单，可给出多条；" +
            "参数写补派的派单说明，须自包含（任务对象、现状、目标、验收标准），不引用对话上下文；" +
            "标题写在参数下一行的 TITLE 行，不超过 30 字",
        },
        {
          name: "ask",
          desc: "无法判断：要求的含义需要用户澄清，或缺口是否成立取决于用户的选择。参数写要问用户的问题",
        },
      ],
      session: "capitalist-brain-wrapup",
      // gap 的参数是补派的派单说明，需要任务说明规范。
      taskBrief: true,
    });
    if (r.fallback) {
      out(`[监工] 收尾复核未完成（${r.error ?? "判定通道不可用"}），按已结束处理`);
      return {verdict: "complete", target: ""};
    }
    if (r.abstained) {
      // 主动弃权表示证据不足以确认“全部完成”，不能像通道故障那样直接按结束处理：
      // 转 ask 请用户确认是否收尾；问题正文用弃权理由或固定兜底，保证 ask 有可展示内容。
      const question = TextUtils.clipText(
        String(r.abstainWhy ?? "").trim() || "收尾复核证据不足，无法确认是否已全部完成，请确认是否结束本批任务。",
        240,
      );
      out(`[监工] 收尾复核证据不足，已转为请用户确认是否结束`);
      return WrapUpService.of().applyVerdict(root, "ask", question, question);
    }
    // 一轮可以补多条派单；缺口的理由取自 gap 动作，标题各自给出。
    const gapItems = WrapUpService.of().gapItemsOf(r.actions);
    if (gapItems.length > 0) {
      const gapWhy = String(r.actions.find((x) => x.name === "gap")?.why ?? "");
      return WrapUpService.of().handleGap(root, gapItems, TextUtils.clipText(gapWhy, 240));
    }
    const pick = r.actions[0];
    const name = String(pick?.name ?? "");
    const arg = String(pick?.arg ?? "").trim();
    const why = TextUtils.clipText(String(pick?.why ?? ""), 240);
    // 提问要有可执行内容；空参数按完成处理，避免登记一条无正文的问题。
    if (name === "ask" && arg) return WrapUpService.of().applyVerdict(root, "ask", arg, why);
    return WrapUpService.of().applyVerdict(root, "complete", "", why);
  }

  /** 收尾：先复核，按结论补派一轮、登记问题或写结束总结。 */
  async wrapUpRun(root: string, out: (s: string) => void): Promise<void> {
    // 上一代的批次不在这里收尾：复核与总结都是面向用户的文字，写在已换代会话里会形成噪声。
    if (!WrapUpService.of().batchInSession(root)) {
      LedgerModel.of().recordEvent(root, "wrapup_skipped", {reason: "batch_before_session"});
      out(`[监工] 这批属于上一代会话，已换会话，不再复核`);
      return;
    }
    const r = await WrapUpService.of().reviewRun(root, out);
    if (r.verdict === "gap") {
      out(`[监工] 收尾复核发现缺口，已提交补派${WrapUpService.of().countText(r.count ?? 1)}`);
      return;
    }
    if (r.verdict === "ask") {
      out(`[监工] 收尾复核需要用户确认，已登记问题：${r.target}`);
      return;
    }
    await SummaryService.of().summarizeRun(root, out);
  }
}
