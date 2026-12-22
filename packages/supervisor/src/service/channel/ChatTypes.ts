/**
 * 对话通道的入参、结果与流式增量类型。
 *
 * 单独成文件：装配、解析、编排三层均要用，放在任一实现文件里均会造成循环依赖。
 */

import type {WorkerHost} from "../worker/WorkerHandle";

export interface AskModelOptions {
  // 要发给模型的提示内容（含上下文）。
  prompt: string;
  // 会话 id：同一 id 的多轮共享上下文。
  sessionId?: string;
  // 工作目录，默认取进程当前目录。
  cwd?: string;
  // 宿主，默认取 impl 层声明的默认值。
  host?: WorkerHost;
  // 空闲超时：连续无 stdout/stderr 输出即判定失败，有输出则重置计时；总时长由 `maxMs` 约束。
  timeoutMs?: number;
  /** 总时长上限（毫秒），默认 {@link LIMITS.defaultMaxMs}。 */
  maxMs?: number;
  // 推理强度；监工判定为语义判断，较低推理强度会退化为关键词匹配。
  effort?: string;
  // 监工对话模型（`supervise --capitalist-model` 写入 supervisor.json）；空表示宿主默认。
  model?: string | undefined;
  /**
   * 宿主令牌，由监工启动时一次性传入；有值时直接写入子进程环境，不读登录态文件
   * （监工通常无读取权限，回退会静默返回空值并表现为“登录状态失效”）。
   */
  token?: string | undefined;
  /**
   * 中止信号：上层收到新的用户消息时终止正在提交的答复或报告，
   * 让用户要求优先得到处理。中止后子进程被结束，本轮按 `aborted` 返回。
   */
  signal?: AbortSignal;
}

export interface AskModelResult {
  ok: boolean;
  // 模型返回的内容（ok 为 false 时是错误说明）。
  text: string;
  /**
   * 调用结束时的上下文已用 token。优先取 result 行 `_meta`，其次取末条 assistant 行的
   * `message.usage.input_tokens`（见 {@link contextUsedOfAssistantMessage}）；两者均无时由调用方估算。
   */
  context_used?: number;
  // 该模型的上下文窗口 token（stream-json 的 modelUsage 里有数值才有）。
  context_window?: number;
  // 这条数值对应的模型名（modelUsage 的键）；宿主未报时默认。
  context_model?: string;
  // 本轮被中止信号终止：预期内结果，调用方据此收尾，不按错误上报也不重试。
  aborted?: boolean;
}

// 流式增量：正文、思考过程、工具调用。工具调用在入参解析完成后可能再带一条 detail（命令 / 路径摘要）。
export type StreamDelta =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; name: string; detail?: string };
