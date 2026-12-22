/**
 * 对话通道的两种计时保护：空闲超时与总时长上限，两条通道语义一致。
 * 默认文案由调用方传入 `fallback()`（已收到的正文），空串表示无正文。
 */

import type {ChildProcess} from "node:child_process";


import {LIMITS} from "./ChatPlanService";
import {WorkerTerminateService} from "../worker/WorkerTerminateService";


export interface ChatTimers {
  // 有字节到达时调用：重置空闲计时。
  touch: () => void;
  // 本轮结束时调用：清除两个计时器，避免已结算的调用遗留计时器。
  stop: () => void;
}

export class ChatTimersService {
  private static instance: ChatTimersService | null = null;

  static of(): ChatTimersService {
    return (ChatTimersService.instance ??= new ChatTimersService());
  }

  // 超时先结束子进程，再按失败结算；进程已退出时 kill 失败不影响结论。
  // 必须按进程树结束：Windows 上 spawn 的是 .cmd shim 或 CLI 入口，只 kill 根进程会留下
  // CLI 及其拉起的 PowerShell / git 等工具进程持续占用会话与端口。
  private killQuietly(child: ChildProcess): void {
    const pid = child.pid;
    try {
      if (pid && Number.isInteger(pid) && pid > 0) {
        WorkerTerminateService.of().killTree(pid);
        return;
      }
      child.kill();
    } catch {
      try {
        child.kill();
      } catch {
        // 进程已退出
      }
    }
  }

  // 起空闲与总时长计时：有输出即重置空闲计时，超时先结束子进程再按失败结算。
  startChatTimers(
    child: ChildProcess,
    opts: { timeoutMs?: number; maxMs?: number },
    done: (r: { ok: false; text: string }) => void,
    fallback: () => string,
  ): ChatTimers {
    const idleMs = opts.timeoutMs ?? LIMITS.defaultTimeoutMs;
    const maxMs = opts.maxMs ?? LIMITS.defaultMaxMs;
    let idleTimer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;

    const stop = (): void => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
    };

    const touch = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        ChatTimersService.of().killQuietly(child);
        done({
          ok: false,
          text: fallback() || `模型连续 ${Math.round(idleMs / 1000)} 秒未响应，已中止：请重试`,
        });
      }, idleMs);
    };
    touch();
    hardTimer = setTimeout(() => {
      ChatTimersService.of().killQuietly(child);
      done({ok: false, text: fallback() || `模型整体耗时超过 ${Math.round(maxMs / 1000)} 秒仍未结束`});
    }, maxMs);
    return {touch, stop};
  }
}
