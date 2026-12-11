/** 命令入口：解析请求、按动作分派，并串行化监工对话。 */

import {API_CODE, ApiError} from "../../../kernel/Errors";
import {SessionLaneService} from "../../judge/SessionLaneService";
import {CmdArgsService} from "./CmdArgsService";
import {COMMAND_HANDLERS, CommandActionsService} from "./CommandActionsService";


/**
 * 看板命令执行：将界面上的操作翻译成监工指令或记录写入。
 *
 * 只做“校验入参 → 写记录 / 调 CLI”，不碰 HTTP，也不组装视图。
 * 状态写入沿用 core 与 supervisor 的既有入口，不另开写路径。
 */

// 本模块的可变状态。模块外不可见。
const state = {
  /**
   * 监工会话串行：同一时刻只调用一次模型，按发送顺序逐条处理；带 thread 的工作进程会话仍并发。
   *
   * 新消息进来时先终止正在执行的那一轮，让用户最新的要求立即得到处理：正在提交的答复或
   * 报告往往要执行几十秒，按顺序等待其结束会让用户以为消息未被接收。排队中的消息不受影响：
   * 中断的是过程，不是要求，用户连发的每一条仍会被依次处理。
   */
  supervisorChatChain: Promise.resolve() as Promise<void>,
  // 当前真正在执行的那一轮；只有轮到它开始执行时才赋值，排队中的不计入。
  activeSupervisorChat: null as AbortController | null,
};


export const COMMAND_ACTIONS = new Set([
  "say",
  "direct",
  "takeover",
  "release",
  "stop-worker",
  "hold-worker",
  "worker-model",
  "clear-threads",
  "clear-thread",
  "new-session",
  "cancel",
  // `close` 是 `cancel` 的旧名，保留兼容旧前端；新代码只用 `cancel`。
  "close",
  "promote",
  "answer",
  "block",
  "unblock",
  "stop-supervisor",
  "pause",
  "resume",
  "wake",
  "revoke",
  "confirm-dispatch",
]);

export class CommandRouterService {
  private static instance: CommandRouterService | null = null;

  static of(): CommandRouterService {
    return (CommandRouterService.instance ??= new CommandRouterService());
  }

  /**
   * 看板下发一条派单时使用的会话 id。
   *
   * 会话按任务隔离，因此必须带派单 id；取不到任务号时返回空串，调用方按新开会话处理，
   * 宁可新建会话，也不将消息送入另一个任务的上下文。
   */
  workerSessionId(dispatchId = ""): string {
    const id = String(dispatchId ?? "").trim();
    if (!id) return "";
    return SessionLaneService.of().laneBaseId(id);
  }

  serializeSupervisorChat<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    state.activeSupervisorChat?.abort();
    const ctl = new AbortController();
    const run = (): Promise<T> => {
      state.activeSupervisorChat = ctl;
      return fn(ctl.signal).finally(() => {
        // 仅在仍属于自己时清空：后续轮次可能已经接手。
        if (state.activeSupervisorChat === ctl) state.activeSupervisorChat = null;
      });
    };
    const queued = state.supervisorChatChain.then(run, run);
    state.supervisorChatChain = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  runCommand(root: string, raw: unknown): Record<string, unknown> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return CmdArgsService.of().rejectCommand("请求体必须是 JSON 对象");
    }
    const body = raw as Record<string, unknown>;
    const action = body.action;
    if (typeof action !== "string" || !COMMAND_ACTIONS.has(action)) {
      throw new ApiError(API_CODE.bad_request, `未知动作：${String(action)}`, {extra: {allowed: [...COMMAND_ACTIONS]}});
    }
    const handler = COMMAND_HANDLERS[action];
    if (!handler) return CmdArgsService.of().rejectCommand(`未知动作：${action}`);
    return handler({
      root,
      action,
      body,
      thread: CmdArgsService.of().asCommandId(body.id, "id") ?? "",
      shard: CmdArgsService.of().asCommandId(body.shard, "shard") ?? "",
      text: CmdArgsService.of().asCommandText(body.text),
      reason: CmdArgsService.of().asCommandText(body.reason),
    });
  }
}
