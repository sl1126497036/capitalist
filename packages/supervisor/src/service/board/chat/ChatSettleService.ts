/** 对话结算：判定一条回复产生了何种动作，并维护未建单列表。 */

import {JsonFileUtils} from "../../../kernel/util/JsonFileUtils";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {NowMarkerRules} from "../../../model/rules/NowMarkerRules";


// 一轮指令最终进入的分支：四种动作分支、只回答与用户撤回。
export type ChatVerdict = "dispatched" | "amended" | "queued" | "promoted" | "answered_only" | "revoked";


export const CHAT_VERDICTS: readonly ChatVerdict[] = [
  "dispatched",
  "amended",
  "queued",
  "promoted",
  "answered_only",
  "revoked",
];


/**
 * 要求特征清单。命中顺序不影响判定；只用于标记未建单提示，不参与是否派单。
 */
export const REQUIREMENT_HINTS: readonly string[] = [
  "改成",
  "改为",
  "换成",
  "挪到",
  "延长",
  "缩短",
  "统一",
  "去掉",
  "删掉",
  "不要",
  "新增",
  "加一个",
  "修复",
  "实现",
  "应该",
];


export interface ChatSettleInput {
  // 指令的消息标识（`2-U2W-<毫秒>` 等）。
  msg_id: string;
  verdict: ChatVerdict;
  // 指令原文：要求特征依据原文判定，不采用模型复述。
  text: string;
  // 指令所在会话（空串 = 监工会话）。
  thread?: string;
  /**
   * 动作记录 id：调度指令记消息编号（`2-S-<毫秒>`），追加到已有派单时记目标派单号。
   * 未产生动作时留空。
   */
  dispatch?: string;
  // 一条指令生成多个派单时的全部指令 id；首个同时写入 `dispatch`。
  dispatches?: string[];
  // 动作名（dispatch / amend 等），便于追溯。
  action?: string;
  // 未产生动作时的原因（通道失败、字数超限、动作不允许等）。
  error?: string;
}


// 一条待处理的指令。
export interface UnhandledChat {
  msg_id: string;
  text: string;
  at: string;
  thread: string;
  hints: string[];
}

export class ChatSettleService {
  private static instance: ChatSettleService | null = null;

  static of(): ChatSettleService {
    return (ChatSettleService.instance ??= new ChatSettleService());
  }

  // 文本里命中的要求特征（去重、保持清单顺序）。
  requirementHints(text: string): string[] {
    const s = String(text ?? "");
    if (!s) return [];
    return REQUIREMENT_HINTS.filter((h) => s.includes(h));
  }

  // `DO:` 动作映射到 verdict；除 dispatch / amend / queue / promote 外统一记 `dispatched`。
  chatVerdictOf(action: string, arg: string): ChatVerdict {
    switch (String(action ?? "").trim().toLowerCase()) {
      case "dispatch":
        // `dispatch --now` 立即占用槽位执行，与 promote 同义；标记的写法与建单共用同一份解析。
        return NowMarkerRules.of().takeNowMarker(String(arg ?? "")).now ? "promoted" : "dispatched";
      case "amend":
        return "amended";
      case "queue":
        return "queued";
      case "promote":
        return "promoted";
      default:
        return "dispatched";
    }
  }

  /**
   * 写一条处置记录。
   *
   * @returns 是否同时写入一条 chat_unhandled 记录（以及命中的特征）。
   */
  settleChat(
    root: string,
    input: ChatSettleInput,
  ): { unhandled: boolean; hints: string[] } {
    const msgId = String(input.msg_id ?? "").trim();
    if (!msgId) return {unhandled: false, hints: []};
    const verdict = CHAT_VERDICTS.includes(input.verdict) ? input.verdict : "answered_only";
    const text = String(input.text ?? "");

    const ids = Array.isArray(input.dispatches) ? input.dispatches.map((x) => String(x ?? "")).filter(Boolean) : [];
    LedgerModel.of().recordEvent(root, "chat_settled", {
      msg_id: msgId,
      verdict,
      ...(input.dispatch ? {dispatch: String(input.dispatch)} : {}),
      ...(ids.length > 1 ? {dispatches: ids} : {}),
      ...(input.action ? {action: String(input.action)} : {}),
      ...(input.thread ? {thread: String(input.thread)} : {}),
      ...(input.error ? {error: String(input.error).slice(0, 300)} : {}),
    });

    if (verdict !== "answered_only") return {unhandled: false, hints: []};
    // remember 动作已经保存记忆；即使正文包含“不要”等词，也不再记为未处理需求。
    if (input.action === "remember") return {unhandled: false, hints: []};

    const hints = ChatSettleService.of().requirementHints(text);
    if (hints.length === 0) return {unhandled: false, hints: []};

    LedgerModel.of().recordEvent(root, "chat_unhandled", {
      msg_id: msgId,
      text: text.slice(0, 4000),
      hints,
      ...(input.thread ? {thread: String(input.thread)} : {}),
    });
    return {unhandled: true, hints};
  }

  // 标记“已答复，不需要动作”的指令，不再列入未建单列表。
  dismissChat(root: string, input: { msg_id: string; reason?: string }): boolean {
    const msgId = String(input.msg_id ?? "").trim();
    if (!msgId) return false;
    LedgerModel.of().recordEvent(root, "chat_dismissed", {
      msg_id: msgId,
      reason: String(input.reason ?? "已答复，不需要动作").slice(0, 120),
    });
    return true;
  }

  /**
   * 按记录顺序还原待处理指令，后写入的记录覆盖先写入的。
   * `chat_unhandled` 入列，`chat_dismissed` 与非 `answered_only` 的 `chat_settled` 出列。
   */
  unhandledFromEvents(rows: Array<Record<string, unknown>>): UnhandledChat[] {
    const pending = new Map<string, UnhandledChat>();
    for (const row of rows) {
      if (!row) continue;
      const name = String(row.event ?? row.kind ?? "");
      const msgId = String(row.msg_id ?? "").trim();
      if (!msgId) continue;
      if (name === "chat_unhandled") {
        pending.set(msgId, {
          msg_id: msgId,
          text: String(row.text ?? ""),
          at: String(row.at ?? ""),
          thread: String(row.thread ?? ""),
          hints: Array.isArray(row.hints) ? row.hints.map((x) => String(x)) : [],
        });
        continue;
      }
      if (name === "chat_dismissed") {
        pending.delete(msgId);
        continue;
      }
      if (name === "chat_settled") {
        const verdict = String(row.verdict ?? "");
        if (verdict && verdict !== "answered_only") pending.delete(msgId);
      }
    }
    return [...pending.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }

  // 读取完整事件记录，列出待处理的指令（时间倒序）。
  listUnhandled(root: string): UnhandledChat[] {
    return ChatSettleService.of().unhandledFromEvents(JsonFileUtils.of().readJsonl<Record<string, unknown>>(LedgerModel.of().eventsPath(root)));
  }

  /**
   * 一条用户消息的对话轮次状态，供撤回判定使用：
   * - `asked`：存在 `supervisor_chat_ask`，说明消息已落盘（区别于完全未知的编号）；
   * - `settled`：已写 `chat_settled`，对话层本轮结束，之后不会再派生新指令；
   * - `at`：消息落盘时间，调用方据此给异常中断的轮次加时效上限。
   */
  askStateOf(root: string, msgId: string): { asked: boolean; settled: boolean; at: string } {
    const id = String(msgId ?? "").trim();
    const empty = {asked: false, settled: false, at: ""};
    if (!id) return empty;
    const rows = JsonFileUtils.of().readJsonl<Record<string, unknown>>(LedgerModel.of().eventsPath(root));
    let at = "";
    let settled = false;
    for (const e of rows) {
      if (String(e.msg_id ?? "") !== id) continue;
      const name = String(e.event ?? e.kind ?? "");
      if (name === "supervisor_chat_ask" && !at) at = String(e.at ?? "");
      if (name === "chat_settled") settled = true;
    }
    return {asked: Boolean(at), settled, at};
  }
}
