/**
 * 对话通道的两条路径：一次性返回与流式返回。
 * 共用装配（{@link planInvocation}）、计时与退出结算，差异只在协议解析。
 */

import {spawn, type ChildProcess} from "node:child_process";


import {FaultService} from "./FaultService";
import {ChatDiagFileModel} from "../../model/record/ChatDiagFileModel";
import {ChatTextService} from "./ChatTextService";
import {ChatPlanService, type Invocation} from "./ChatPlanService";
import {ChatStreamService, type StreamState} from "./ChatStreamService";
import {ChatTimersService, type ChatTimers} from "./ChatTimersService";
import type {AskModelOptions, AskModelResult, StreamDelta} from "./ChatTypes";


// 进程结束时的退出信息，退出结算根据退出信息拼诊断。
interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export class ChatAskService {
  private static instance: ChatAskService | null = null;

  static of(): ChatAskService {
    return (ChatAskService.instance ??= new ChatAskService());
  }

  // 起一个临时 CLI 进程；prompt 经 argv 传入，stdin 置空。
  private spawnChat(inv: Invocation, opts: AskModelOptions): ChildProcess {
    return spawn(inv.entry.bin, inv.argv, {
      cwd: opts.cwd ?? process.cwd(),
      env: inv.env,
      windowsHide: true,
      shell: inv.entry.shell,
      // prompt 走 argv；stdin 置空。
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  // 失败时保留原始诊断：界面只给路径，stderr 原文含账号信息，不进消息流。
  private diagOf(inv: Invocation, caller: string, exit: ExitInfo, err: string, rawTail?: string): string {
    const rec: Record<string, unknown> = {
      at: new Date().toISOString(),
      caller,
      host: inv.host,
      bin: inv.entry.bin,
      shell: inv.entry.shell,
      code: exit.code,
      signal: exit.signal,
      err: ChatTextService.of().tailOf(err, 4000),
    };
    if (rawTail !== undefined) rec.raw_tail = rawTail;
    return ChatDiagFileModel.of().writeChatDiagFile(rec);
  }

  // 一次性通道的退出结算：正文像宿主拒绝说明时作废，正文为空才按诊断与退出码给原因。
  private settleOnce(inv: Invocation, out: string, err: string, exit: ExitInfo, done: (r: AskModelResult) => void): void {
    const raw = out.trim();
    const kind = FaultService.of().judgeFault("reply", raw);
    if (kind) return done({ok: false, text: FaultService.of().faultText(kind)});
    if (raw) return done({ok: true, text: raw});
    const reason = ChatTextService.of().emptyExitReason(err, exit.code, exit.signal);
    const diag = err.trim() ? ChatAskService.of().diagOf(inv, "askModel", exit, err) : "";
    done({ok: false, text: ChatTextService.of().withDiag(reason, diag)});
  }

  // 流式通道的退出结算：先解析残段，协议分类优先、正文其次，正文为空才看原始输出与诊断。
  private settleStream(
    inv: Invocation,
    opts: AskModelOptions & { onDelta: (d: StreamDelta) => void },
    st: StreamState,
    exit: ExitInfo,
    done: (r: AskModelResult) => void,
  ): void {
    if (st.pending) ChatStreamService.of().handleStreamLine(st.pending, opts.onDelta, st);
    if (process.env.CAPITALIST_CHAT_DEBUG) ChatAskService.of().writeDebugDump(inv, st, exit);
    const raw = st.text.trim();
    /*
     * 协议行给出分类时以协议为准；只有正文时才看正文。正文作用域的判据要求整段像宿主
     * 转述的拒绝说明（长度、无动作行、带协议特征），模型正常回答里提到额度不计。
     */
    const kind = st.resultFault || FaultService.of().judgeFault("reply", raw);
    if (kind) return done({ok: false, text: FaultService.of().faultText(kind)});
    if (raw) return done({ok: true, text: raw});
    // 正文为空但原始输出含上游错误时，按原始行判读。
    const upstream = ChatTextService.of().upstreamErrorOf(st.rawAll);
    if (upstream) return done({ok: false, text: upstream});
    const reason = ChatTextService.of().emptyExitReason(st.err, exit.code, exit.signal);
    const diag = st.err.trim() || st.rawAll ? ChatAskService.of().diagOf(inv, "askModelStream", exit, st.err, st.rawAll.slice(-2000)) : "";
    done({ok: false, text: ChatTextService.of().withDiag(reason, diag)});
  }

  // 调试日志写盘失败不影响主流程。
  private writeDebugDump(inv: Invocation, st: StreamState, exit: ExitInfo): void {
    ChatDiagFileModel.of().writeChatDiagFile({
      at: new Date().toISOString(),
      code: exit.code,
      signal: exit.signal,
      args: inv.args,
      text_len: st.text.length,
      err: st.err,
      raw_len: st.rawAll.length,
      raw_tail: st.rawAll.slice(-2000),
    });
  }

  /**
   * 抢占：先 SIGTERM 让宿主收尾，2 秒后仍不退则 SIGKILL，按 `aborted` 结算而非错误。
   * @returns 移除监听的函数，本轮结束必须调用，否则复用的信号会留下失效引用。
   */
  private attachAbort(
    child: ChildProcess,
    signal: AbortSignal | undefined,
    done: (r: AskModelResult) => void,
  ): () => void {
    if (!signal) return () => {
    };
    const onAbort = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // 已退出
      }
      const hard = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // 已退出
        }
      }, 2_000);
      // 不阻止进程退出：本轮已经结束，不需要为强杀计时器保活。
      hard.unref?.();
      done({ok: false, aborted: true, text: ""});
    };
    if (signal.aborted) {
      onAbort();
      return () => {
      };
    }
    signal.addEventListener("abort", onAbort, {once: true});
    return () => signal.removeEventListener("abort", onAbort);
  }

  /**
   * 向模型提交 prompt 并返回自然语言文本，不解析动作；动作由调用方按 `parseReply` 处理。
   * @returns `ok:false` 表示通道不可用（找不到 CLI / 无凭证 / 超时），由调用方回落处理。
   */
  async askModel(opts: AskModelOptions): Promise<AskModelResult> {
    const plan = await ChatPlanService.of().planInvocation(opts, "text");
    if (!plan.ok) return {ok: false, text: plan.text};
    const inv = plan.inv;

    return await new Promise<AskModelResult>((resolve) => {
      let out = "";
      let err = "";
      let settled = false;
      let timers: ChatTimers = {
        touch: () => {
        }, stop: () => {
        }
      };
      const done = (r: AskModelResult): void => {
        if (settled) return;
        settled = true;
        timers.stop();
        resolve(r);
      };

      const child = ChatAskService.of().spawnChat(inv, opts);
      timers = ChatTimersService.of().startChatTimers(child, opts, done, () => "");

      child.stdout?.on("data", (d: Buffer) => {
        out += d.toString("utf8");
        // 收到内容即重置空闲计时。
        timers.touch();
      });
      child.stderr?.on("data", (d: Buffer) => {
        err += ChatTextService.of().decodeDiag(d);
        timers.touch();
      });
      child.on("error", (e) => done({ok: false, text: `启动模型失败：${e.message}`}));
      child.on("exit", (code, signal) => ChatAskService.of().settleOnce(inv, out, err, {code, signal}, done));
    });
  }

  /**
   * 流式版：逐行解析 stream-json 事件，边生成边回调增量（正文 / 思考 / 工具调用）。
   * @returns 结束时返回拼成的完整文本，供调用方解析动作。
   */
  async askModelStream(
    opts: AskModelOptions & { onDelta: (d: StreamDelta) => void },
  ): Promise<AskModelResult> {
    // 进程尚未启动即被抢占：直接返回，不产生一次模型调用，也不必关心通道是否可用。
    if (opts.signal?.aborted) return {ok: false, aborted: true, text: ""};
    const plan = await ChatPlanService.of().planInvocation(opts, "stream-json");
    if (!plan.ok) return {ok: false, text: plan.text};
    const inv = plan.inv;
    const st = ChatStreamService.of().createStreamState();

    return await new Promise<AskModelResult>((resolve) => {
      let settled = false;
      let timers: ChatTimers = {
        touch: () => {
        }, stop: () => {
        }
      };
      let detachAbort = (): void => {
      };
      const done = (r: AskModelResult): void => {
        if (settled) return;
        settled = true;
        timers.stop();
        // 本轮已结束时必须移除中止监听，否则上层复用的信号会留下一条失效引用。
        detachAbort();
        resolve({
          ...r,
          ...(st.ctxUsed !== undefined ? {context_used: st.ctxUsed} : {}),
          ...(st.ctxWindow !== undefined ? {context_window: st.ctxWindow} : {}),
          ...(st.ctxModel ? {context_model: st.ctxModel} : {}),
        });
      };

      const child = ChatAskService.of().spawnChat(inv, opts);
      detachAbort = ChatAskService.of().attachAbort(child, opts.signal, done);
      // 流式版逐段输出，整体耗时长于一次性返回，但空闲语义相同。
      timers = ChatTimersService.of().startChatTimers(child, opts, done, () => st.text);

      child.stdout?.on("data", (d: Buffer) => {
        ChatStreamService.of().feedStreamChunk(d.toString("utf8"), opts.onDelta, st);
        timers.touch();
      });
      child.stderr?.on("data", (d: Buffer) => {
        st.err += ChatTextService.of().decodeDiag(d);
        timers.touch();
      });
      child.on("error", (e) => done({ok: false, text: `启动模型失败：${e.message}`}));
      child.on("exit", (code, signal) => ChatAskService.of().settleStream(inv, opts, st, {code, signal}, done));
    });
  }
}
