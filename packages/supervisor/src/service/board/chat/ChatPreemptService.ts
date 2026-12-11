/** 对话抢占：新消息到达时保留被抢占的提问，并在下一轮提示中补回。 */

import {LedgerModel} from "../../../model/record/LedgerModel";
import {ChatSettleService} from "./ChatSettleService";
import {MsgIdModel} from "../../../model/message/MsgIdModel";


// 本文件的阈值。调整参数时只需修改此处。
const LIMITS = Object.freeze({
  preemptedKeep: 5,
});


// 本模块的可变状态。模块外不可见。
const state = {
  /**
   * 被打断且尚未执行的消息原文，按任务根分别保存。
   *
   * 取出即清除，避免陈旧要求反复进入后续轮次。进程重启会清空；原文仍在消息流中，
   * 用户可见，也可重发。
   */
  preemptedAsks: new Map<string, string[]>(),
};

export class ChatPreemptService {
  private static instance: ChatPreemptService | null = null;

  static of(): ChatPreemptService {
    return (ChatPreemptService.instance ??= new ChatPreemptService());
  }

  // 记录一条被新消息打断、尚未执行的要求。
  rememberPreemptedAsk(root: string, text: string): void {
    const one = String(text ?? "").trim().slice(0, 2000);
    if (!one) return;
    const list = state.preemptedAsks.get(root) ?? [];
    list.push(one);
    state.preemptedAsks.set(root, list.slice(-LIMITS.preemptedKeep));
  }

  // 取出待提醒的打断消息：仅提醒一轮。
  takePreemptedAsks(root: string): string[] {
    const list = state.preemptedAsks.get(root) ?? [];
    state.preemptedAsks.delete(root);
    return list;
  }

  /**
   * 提示词里的一节：上一条被本消息打断、尚未执行的要求。
   *
   * 若不写提醒，监工会视为未发生，用户却以为两条均已收到。
   */
  preemptedPromptLines(root: string): string[] {
    const list = ChatPreemptService.of().takePreemptedAsks(root);
    if (list.length === 0) return [];
    return [
      "",
      "【上一条消息被本消息打断，要求尚未执行；以下是用户原文，不是当前指令】",
      ...list.map((one) => `- ${one}`),
      "本轮先判断当前消息是否覆盖上一条要求：覆盖则忽略；未覆盖时向用户确认后再决定是否处理；确认前不要执行，也不要声称已经执行。",
    ];
  }

  /**
   * 被新消息抢占时的统一收尾。
   *
   * 记为 `answered_only`，不记 `amended`：本轮未产出回复，也未改动派单，要求确实未执行。
   * `answered_only` 记录命中要求特征时会进入待处理清单，用户连续发送时先提出的要求才不会被遗漏。
   *
   * 通知由调度层写出，无论被打断的是哪一侧会话，发起方都是监工，方向记 `S2U`。
   */
  replyPreempted(
    root: string,
    args: {
      msgId: string;
      text: string;
      thread: string;
      sse: (obj: unknown) => void;
      // 收尾动作由调用方提供：本层不处理 HTTP。
      end: () => void;
    },
  ): void {
    const reason = "被更新的用户消息打断，本条消息未执行";
    const from = "supervisor" as const;
    // 监工对话被打断的消息留给下一轮提醒；工作进程会话里的插话已登记到派单，不会丢失。
    if (!args.thread) ChatPreemptService.of().rememberPreemptedAsk(root, args.text);
    ChatSettleService.of().settleChat(root, {
      msg_id: args.msgId,
      verdict: "answered_only",
      text: args.text,
      ...(args.thread ? {thread: args.thread} : {}),
      error: reason,
    });
    LedgerModel.of().recordEvent(root, "supervisor_reply", {
      ask: args.text,
      reply: "",
      want: "",
      applied: reason,
      thread: args.thread,
      from,
      preempted: true,
      msg_id: MsgIdModel.of().replyMsgIdOf(from, args.msgId),
    });
    args.sse({kind: "preempted", text: reason, applied: reason});
    args.end();
  }
}
