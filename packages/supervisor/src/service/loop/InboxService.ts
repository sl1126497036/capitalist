/**
 * 收件箱：登记未答复的询问，提交给用户之前核对问题是否仍然成立，并对长期无人处理的问题提醒一次。
 */

import {InboxModel, INBOX_GATE, type InboxRecord} from "../../model/dispatch/InboxModel";
import {SupervisorRecordModel} from "../../model/record/SupervisorRecordModel";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {AskScopeRules} from "../../domain/ask/AskScopeRules";
import {LedgerModel} from "../../model/record/LedgerModel";
import {TextUtils} from "../../kernel/util/TextUtils";
import {ClockUtils} from "../../kernel/util/ClockUtils";
import {BrainService} from "../judge/BrainService";
import {ActionLogService} from "./actions/shared/ActionLogService";


// 复核通道的单条超时时间。单次判定可能耗时数十秒，同一时刻只处理一条，积压后分轮执行。
const GATE_TIMEOUT_MS = 90_000;
// 传给调度层的背景长度上限：上下文过长会挤占关键判断信息。
const GATE_BACKGROUND_MAX = 300;


// 本模块的可变状态。模块外不可见。
const state = {
  // 按任务根记录畸形记录签名：同一批畸形行只告警一次，签名变化才重新记录。
  lastInboxWarnSig: new Map<string, string>(),
};

export class InboxService {
  private static instance: InboxService | null = null;

  static of(): InboxService {
    return (InboxService.instance ??= new InboxService());
  }

  // 是否正在复核：单次模型调用可能耗时数十秒，因此不并发执行。
  private reviewing = false;

  openAsks(root: string): Array<Record<string, unknown>> {
    return InboxModel.of().openInboxAsks(root) as Array<Record<string, unknown>>;
  }

  /**
   * 需要用户回答的问题（看板展示与待答计数的唯一判定依据）。
   *
   * 工作进程的提问先在监工处处理：监工在线时不进入收件箱，监工无法处理并转交后才出现；
   * 监工不在线时无人接手，问题直接归属用户，避免问题搁置无人答复。
   */
  userAsks(root: string): InboxRecord[] {
    const alive = SupervisorRecordModel.of().isSupervisorAlive(root);
    return InboxModel.of()
      .openInboxAsks(root)
      // 待复核问题尚未展示给用户；避免先展示再撤回，让用户误以为问题异常出现或消失。
      .filter((q) => q.gate !== INBOX_GATE.pending)
      .filter((q) => AskScopeRules.of().asksUser(q, alive));
  }

  /**
   * 提问前复核：逐条将挂起问题交给调度层，确认是否仍需向用户提问。
   *
   * 复核通过后放开问题并保存背景，后续直接读取；判定过期则关闭问题，不再展示。
   * 模型不可用或结论无法解析时放行，避免问题停留在待复核状态，导致用户无法处理。
   */
  reviewPending(root: string, out: (s: string) => void): void {
    if (InboxService.of().reviewing) return;
    const ask = InboxService.of().gateQueue(root)[0];
    if (!ask) return;
    InboxService.of().reviewing = true;
    void (async () => {
      try {
        await InboxService.of().reviewOne(root, ask, out);
      } catch (err) {
        InboxService.of().passGate(root, ask, "", `复核出错：${TextUtils.errText(err)}`);
      } finally {
        InboxService.of().reviewing = false;
      }
    })();
  }

  // 待复核队列：无归属且尚未通过复核的问题。关联派单或分片的问题属于运行中的执行对象，不参与复核。
  private gateQueue(root: string): InboxRecord[] {
    return InboxModel.of()
      .openInboxAsks(root)
      .filter((q) => q.gate !== INBOX_GATE.passed)
      .filter((q) => AskScopeRules.of().isStandalone({dispatch: String(q.dispatch ?? ""), shard: String(q.shard ?? "")}));
  }

  private async reviewOne(root: string, ask: InboxRecord, out: (s: string) => void): Promise<void> {
    const r = await BrainService.of().decide({
      root,
      question: "该问题是否继续提给用户？",
      facts: InboxService.of().gateFacts(root, ask),
      actions: [
        {
          name: "ask",
          desc: "继续向用户提问；参数填写一句不超过 40 字的提问背景，说明仍需提问的原因。无法判断时选择此项。",
        },
        {
          name: "drop",
          desc: "不再向用户提问；参数填写不超过 40 字的关闭原因。问题已过期、与当前任务无关，或答案已不影响执行时选择此项。",
        },
      ],
      session: "capitalist-brain-ask-gate",
      timeoutMs: GATE_TIMEOUT_MS,
    });
    const first = r.actions[0];
    const say = InboxService.of().clip(String(first?.arg ?? ""), 80);
    if (r.abstained) {
      // 主动弃权：不关闭问题，保守放行到用户侧；note 与通道失败区分，便于事后核对弃权原因。
      InboxService.of().passGate(
        root,
        ask,
        "",
        `调度层证据不足，暂保留提问：${String(r.abstainWhy ?? "").slice(0, 120)}`,
      );
      return;
    }
    if (!first || r.fallback) {
      InboxService.of().passGate(root, ask, "", `复核通道未给出结论：${String(r.error ?? "")}`);
      return;
    }
    if (first.name === "drop") {
      InboxService.of().dropGate(root, ask, say || "复核判定该问题已过期", out);
      return;
    }
    InboxService.of().passGate(root, ask, say, "");
  }

  // 复核通过：写入提问背景和复核时间。模型未返回背景时，使用记录中的上下文兜底，确保后续仍有内容可读。
  private passGate(root: string, ask: InboxRecord, background: string, note: string): void {
    const text = background || InboxService.of().clip(String(ask.background || ask.context || ""), GATE_BACKGROUND_MAX);
    InboxModel.of().markAskGate(root, ask.id, text);
    LedgerModel.of().recordEvent(root, "ask_gate_passed", {
      ask: ask.id,
      background: text.slice(0, 120),
      ...(note ? {note: note.slice(0, 160)} : {}),
    });
  }

  // 判定过期：关闭问题并记录原因。关闭状态使用固定原因码，模型返回的理由写入事件和日志，便于事后核对。
  private dropGate(root: string, ask: InboxRecord, why: string, out: (s: string) => void): void {
    InboxModel.of().closeAsks(root, {ask: ask.id}, "stale_before_ask");
    LedgerModel.of().recordEvent(root, "ask_dropped", {ask: ask.id, why: why.slice(0, 200)});
    out(`[监工] 问题 ${ask.id} 不再提给用户：${why}`);
  }

  /**
   * 复核事实：提问背景、提出时间、等待时长和当前进行中的任务需求。
   *
   * 背景优先使用已保存内容；旧记录缺少该字段时读取上下文，并在复核通过后写入。
   */
  private gateFacts(root: string, ask: InboxRecord): string[] {
    const saved = InboxService.of().clip(String(ask.background ?? ""), GATE_BACKGROUND_MAX);
    const background = saved || InboxService.of().clip(String(ask.context ?? ""), GATE_BACKGROUND_MAX) || "（未记录）";
    const at = String(ask.at ?? "");
    // 时间按本机时区输出，便于模型判断先后；直接写 ISO 字符串可能被误读为本地时间。
    const atText = ClockUtils.dateTimeOf(at) || "（未记录）";
    return [
      `提问背景：${background}`,
      `时间：${atText}，距今${InboxService.of().agoText(at)}`,
      `当前进行中的任务需求：${InboxService.of().focusOf(root)}`,
    ];
  }

  // 进行中的任务需求：派单标题加状态，最多三条；没有派单时明确返回“无”，避免模型根据空值推测。
  private focusOf(root: string): string {
    const live = DispatchReadsModel.of()
      .readDispatches(root)
      .slice(0, 3)
      .map((d) => {
        const title = String((d as { title?: string }).title ?? "").trim() || String(d.action ?? "");
        return `${String(d.id)} ${String(d.status ?? "")}｜${InboxService.of().clip(title, 40)}`;
      });
    return live.length > 0 ? live.join("；") : "无（当前没有进行中的任务）";
  }

  // 经过时间只保留分钟、小时、天三档，满足过期判断需要，不增加更多单位。
  private agoText(at: string): string {
    const ts = Date.parse(at);
    if (!Number.isFinite(ts)) return "未知";
    const minutes = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
    if (minutes < 60) return `${minutes} 分钟`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时`;
    return `${Math.floor(hours / 24)} 天`;
  }

  // 压缩换行并限制长度，避免多行或超长文本影响提示词结构。
  private clip(text: string, max: number): string {
    return text.replace(/\s+/g, " ").trim().slice(0, max);
  }

  /**
   * 畸形 inbox 记录一律忽略、不改变调度状态，仅记录一条 warn 事件。
   * @returns 被忽略的条数，0 表示记录无异常。
   */
  warnIgnoredInbox(root: string, out: (s: string) => void): number {
    const {ignored, skipped} = InboxModel.of().readInbox(root);
    if (ignored.length === 0) {
      state.lastInboxWarnSig.delete(root);
      return 0;
    }
    const sig = InboxModel.of().ignoredSignature(ignored);
    if (state.lastInboxWarnSig.get(root) === sig) return ignored.length;
    state.lastInboxWarnSig.set(root, sig);

    LedgerModel.of().recordEvent(root, "warn", {
      kind: "inbox_malformed",
      ignored: ignored.length,
      samples: ignored.slice(0, 5).map((i) => ({line: i.line, reason: i.reason})),
      skipped_files: skipped,
    });
    ActionLogService.of().detail(
      `[监工] inbox 有 ${ignored.length} 条畸形记录已忽略（不参与调度）：` +
      `${ignored
        .slice(0, 3)
        .map((i) => `第 ${i.line} 行 ${i.reason}`)
        .join("；")}${ignored.length > 3 ? " …" : ""}`,
    );
    return ignored.length;
  }

  // ask 正文的两种历史字段：text（capitalist ask）与 question（早期 raiseAsk），统一经此读取。
  askText(q: Record<string, unknown>): string {
    return String(q.text ?? q.question ?? "");
  }
}
