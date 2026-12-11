/**
 * stream-json 协议行解析：将一行事件翻译成增量回调与上下文数值，不判断成败。
 * 数值累计在 {@link StreamState} 里，由编排层在退出时统一结算。
 */

import {FaultService, type FaultKind} from "./FaultService";
import {ChatObserveService} from "./ChatObserveService";
import type {StreamDelta} from "./ChatTypes";


// 一次流式调用过程中累积的状态；编排层读取状态结算，解析层写入状态。
export interface StreamState {
  // 已收到的正文，退出时作为结果返回。
  text: string;
  // 尚未收到换行的残段，下一次追加时接续。
  pending: string;
  // 原始 stdout 累积（限长），仅用于上游错误识别与诊断尾部。
  rawAll: string;
  // 诊断通道原文。
  err: string;
  // result 行的上下文已用；assistant 行有数值时被覆盖。
  ctxUsed?: number;
  // result 行的上下文窗口。
  ctxWindow?: number;
  // 数值对应的模型名。
  ctxModel?: string;
  // result 行的上游拒绝分类；非空表示本次调用被上游拒绝。
  resultFault: FaultKind;
}


// 原始输出的累积上限：长会话不必将整段 stdout 留在内存里。
export const RAW_KEEP = 200_000;

export class ChatStreamService {
  private static instance: ChatStreamService | null = null;

  static of(): ChatStreamService {
    return (ChatStreamService.instance ??= new ChatStreamService());
  }

  createStreamState(): StreamState {
    return {text: "", pending: "", rawAll: "", err: "", resultFault: ""};
  }

  // `content_block_delta` 的正文与思考增量；空增量不下发。
  private emitDelta(event: Record<string, unknown>, onDelta: (d: StreamDelta) => void, st: StreamState): void {
    const delta = (event.delta ?? {}) as Record<string, unknown>;
    const kind = String(delta.type ?? "");
    if (kind === "thinking_delta") {
      const t = String(delta.thinking ?? "");
      if (t) onDelta({kind: "thinking", text: t});
      return;
    }
    if (kind !== "text_delta") return;
    const t = String(delta.text ?? "");
    if (!t) return;
    st.text += t;
    onDelta({kind: "text", text: t});
  }

  // `content_block_start` 里的工具调用；忽略其他块类型。
  private emitBlockStart(event: Record<string, unknown>, onDelta: (d: StreamDelta) => void): void {
    const block = (event.content_block ?? {}) as Record<string, unknown>;
    if (String(block.type ?? "") !== "tool_use") return;
    onDelta({kind: "tool", name: String(block.name ?? "工具")});
  }

  // `result` 行：上下文数值与上游拒绝分类均以 result 行为准。
  private readResultRow(row: Record<string, unknown>, st: StreamState): void {
    const usage = ChatObserveService.of().contextUsageOfResult(row);
    if (usage.used !== null) st.ctxUsed = usage.used;
    if (usage.window !== null) st.ctxWindow = usage.window;
    const model = ChatObserveService.of().contextModelOfResult(row);
    if (model) st.ctxModel = model;
    // 上游拒绝时记下分类，避免把正文当作模型回答。
    const fault = FaultService.of().judgeResultFault(row);
    if (fault.kind) st.resultFault = fault.kind;
  }

  // `assistant` 行：本次请求占用与本次实际使用的模型名。
  private readAssistantRow(row: Record<string, unknown>, st: StreamState): void {
    // assistant 行的 usage 为本次请求占用；result 行的 usage 为会话累计值，不能当占用。
    const used = ChatObserveService.of().contextUsedOfAssistantMessage(row);
    if (used !== null) st.ctxUsed = used;
    // assistant 行带本次实际使用的模型名；result 行缺 modelUsage 时用 assistant 行补上。
    const model = ChatObserveService.of().assistantModelOf(row);
    if (model) st.ctxModel = model;
  }

  // 解析一行事件：只看 assistant / result / stream_event，非 JSON 行直接丢弃（进程被杀会写半行）。
  handleStreamLine(line: string, onDelta: (d: StreamDelta) => void, st: StreamState): void {
    if (!line.trim()) return;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (row.type === "assistant") return ChatStreamService.of().readAssistantRow(row, st);
    if (row.type === "result") return ChatStreamService.of().readResultRow(row, st);
    if (row.type !== "stream_event") return;
    const event = (row.event ?? {}) as Record<string, unknown>;
    const eventType = String(event.type ?? "");
    if (eventType === "content_block_start") return ChatStreamService.of().emitBlockStart(event, onDelta);
    if (eventType === "content_block_delta") ChatStreamService.of().emitDelta(event, onDelta, st);
  }

  /**
   * 收一段 stdout：累积原始输出、拼入待解析缓冲，按换行切出完整行逐条解析。
   *
   * 尾部残段留在 `pending`，等下一次追加或进程退出时再解析，避免将半条 JSON 判成非法行。
   */
  feedStreamChunk(chunk: string, onDelta: (d: StreamDelta) => void, st: StreamState): void {
    if (st.rawAll.length < RAW_KEEP) st.rawAll += chunk;
    st.pending += chunk;
    let cut = st.pending.indexOf("\n");
    while (cut >= 0) {
      const line = st.pending.slice(0, cut);
      st.pending = st.pending.slice(cut + 1);
      ChatStreamService.of().handleStreamLine(line, onDelta, st);
      cut = st.pending.indexOf("\n");
    }
  }
}
