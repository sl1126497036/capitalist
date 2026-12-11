/** Claude 风格 hook 协议共用实现：同一套事件名、stdin JSON 与 `permissionDecision` 输出，各 impl 只声明差异。
 *  差异走三种覆写：`extraPoints()` 加事件名、`parse()` 改 payload 字段、`deny()` / `inject()` 改决策形态。 */

import {
  HookDecision,
  HookFacet,
  LifecyclePoint,
  NativePayload,
  UnifiedEvent,
  POINT_ALIASES,
  ContractGateway
} from "../../ContractGateway";

/**
 * 参照协议的事件表。
 *
 * 不映射动作后事件：工具已执行，判定无法阻止，且会给同一条命令重复记违规。
 */
const SHARED_POINTS: Record<string, LifecyclePoint> = {
  PreToolUse: "on_action",
  UserPromptSubmit: "on_idle",
  SessionStart: "on_start",
  SessionEnd: "on_start",
  Stop: "on_stop",
  SubagentStop: "on_stop",
  PreCompact: "on_compact",
  PostCompact: "on_compact",
  Notification: "on_start",
};

// 参照协议下，生命周期点回填到原生事件名时用的名字（用于组装返回结构）。
const NATIVE_NAMES: Record<LifecyclePoint, string> = {
  on_action: "PreToolUse",
  on_idle: "UserPromptSubmit",
  on_start: "SessionStart",
  on_compact: "PreCompact",
  on_stop: "Stop",
};

/**
 * 构造参照协议 hook facet 时的选项。
 *
 * `guessPriority` 只影响手工配置（`--agent` 缺失）时的猜测顺序，不影响工作进程探测。
 */
export interface ClaudeStyleOptions {
  // 未指定 `--agent` 时用于猜测宿主的优先级，见 HookFacet.guessPriority
  guessPriority?: number;
}

/**
 * 参照协议的 hook facet 实现。
 *
 * 全部方法均不抛出异常：字段缺失给空值，无法映射的事件返回 null。
 */
class ClaudeStyleHook implements HookFacet {
  // 声明注入能到达模型上下文。
  readonly injects: boolean = true;
  // 声明拒绝带结构化输出。
  readonly structuredDeny: boolean = true;
  readonly guessPriority?: number;

  constructor(opts: ClaudeStyleOptions = {}) {
    if (opts.guessPriority !== undefined) this.guessPriority = opts.guessPriority;
  }

  // 平台额外认的事件名，与共用表合并；同名时平台优先。
  protected extraPoints(): Record<string, LifecyclePoint> {
    return {};
  }

  /**
   * 原生事件名到生命周期点的映射。
   *
   * 返回 null 表示不参与监督。
   */
  pointFor(native: string): LifecyclePoint | null {
    const extra = this.extraPoints();
    if (Object.prototype.hasOwnProperty.call(extra, native)) return extra[native] ?? null;
    if (Object.prototype.hasOwnProperty.call(SHARED_POINTS, native)) {
      return SHARED_POINTS[native] ?? null;
    }
    // 同时接受中性名（action / idle / stop），手写配置不必先查事件表
    if (Object.prototype.hasOwnProperty.call(POINT_ALIASES, native)) {
      return POINT_ALIASES[native] ?? null;
    }
    return null;
  }

  /**
   * 解析 payload。
   *
   * 字段名按参照协议读取，缺失时按字段语义回落（`cwd` 用进程当前工作目录，其余取空值），不抛出异常：
   * hook 抛异常在多数宿主中表现为 hook 失败，会阻断正常会话。
   */
  parse(payload: NativePayload, native: string): UnifiedEvent {
    const toolInput = ContractGateway.of().obj(payload.tool_input ?? payload.toolInput);
    return {
      point: this.pointFor(native) ?? "on_idle",
      native,
      sessionId: ContractGateway.of().str(payload.session_id ?? payload.sessionId),
      cwd: ContractGateway.of().str(payload.cwd) || process.cwd(),
      tool: ContractGateway.of().str(payload.tool_name ?? payload.toolName),
      toolInput,
      transcript: ContractGateway.of().str(payload.transcript_path ?? payload.transcriptPath),
      prompt: ContractGateway.of().str(payload.prompt ?? payload.user_prompt ?? payload.message),
    };
  }

  /**
   * 放行。退出码 0，无输出。
   */
  passthrough(): HookDecision {
    return {code: 0};
  }

  /**
   * 拒绝。
   *
   * 输出结构化 JSON，同时带 `permissionDecision` 与 `permissionDecisionReason`。
   * `on_stop` 不接受 `permissionDecision`，改用通用的 block 形式。
   */
  deny(reason: string, point: LifecyclePoint, _sessionId: string): HookDecision {
    if (point === "on_stop") {
      return {code: 0, stdout: JSON.stringify({decision: "block", reason})};
    }
    return {
      code: 0,
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: NATIVE_NAMES[point],
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      }),
    };
  }

  /**
   * 注入上下文。
   *
   * 提交输入类事件（on_idle / on_start）使用 `additionalContext` 字段送达上下文，其余事件使用 `systemMessage` 字段。
   */
  inject(context: string, point: LifecyclePoint, _sessionId: string): HookDecision {
    if (point === "on_idle" || point === "on_start") {
      return {
        code: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: NATIVE_NAMES[point],
            additionalContext: context,
          },
        }),
      };
    }
    return {code: 0, stdout: JSON.stringify({systemMessage: context})};
  }
}

export {ClaudeStyleHook};
