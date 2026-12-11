/** 用户消息承接方的唯一判定：会话归监工，或请求声明由监工承接，其余交给工作进程。 */

import {MsgIdModel, type MsgDirection} from "../../../model/message/MsgIdModel";


// 监工会话在前端的选择值，工作进程会话不使用。
export const SUPERVISOR_THREAD = "capitalist";


// 请求声明的承接方：工作进程会话内按“监工介入”发送时使用。
export const SUPERVISOR_VIA = "capitalist";


// 用户消息的承接方。
export type ChatCarrier = "supervisor" | "worker";

export class ChatDirectionService {
  private static instance: ChatDirectionService | null = null;

  static of(): ChatDirectionService {
    return (ChatDirectionService.instance ??= new ChatDirectionService());
  }

  /**
   * 判定一条对话请求由谁承接。
   *
   * @param input.thread 会话归属；监工会话为空串或 {@link SUPERVISOR_THREAD}。
   * @param input.via 请求声明的承接方；工作进程会话内发起监工介入时为 {@link SUPERVISOR_VIA}。
   */
  chatCarrierOf(input: { thread?: string; via?: string }): ChatCarrier {
    const thread = String(input.thread ?? "").trim();
    const via = String(input.via ?? "").trim();
    if (via === SUPERVISOR_VIA) return "supervisor";
    if (!thread || thread === SUPERVISOR_THREAD) return "supervisor";
    return "worker";
  }

  /** 一条对话请求的用户消息方向段：由 {@link chatCarrierOf} 的承接方映射。 */
  chatDirectionOf(input: { thread?: string; via?: string }): MsgDirection {
    return MsgIdModel.of().userMsgDirectionOf(ChatDirectionService.of().chatCarrierOf(input));
  }
}
