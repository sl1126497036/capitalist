// 看板对话路由：读取请求体、按会话串行并绑定 AbortSignal，其余交由 chatTurn 处理。

import {HostDetectGateway} from "../../../adapter/agent/HostDetectGateway";
import {ParseUtils} from "../../../kernel/util/ParseUtils";
import type {RouteDef} from "../RouteDef";
import type {BoardCtx} from "../../../service/board/BoardTypes";
import {CommandRouterService} from "../../../service/board/command/CommandRouterService";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {AgentRegistry} from "../../../adapter/agent/AgentRegistry";
import type {WorkerHost} from "../../../service/worker/WorkerHandle";
import {ChatTurnService, type ChatTurnBody, type ChatSink} from "../../../service/board/chat/ChatTurnService";

export class ChatApi {
  private static instance: ChatApi | null = null;

  static of(): ChatApi {
    return (ChatApi.instance ??= new ChatApi());
  }

  // 对话所用宿主：优先取监工记录里的值，其次取运行时覆盖值。
  private chatHostOf(root: string): WorkerHost | null {
    const saved = String(SupervisorRecordModel.of().loadSupervisor(root)?.host ?? "").trim();
    if (saved) return saved as WorkerHost;
    const live = HostDetectGateway.of().hostOverrideOf();
    return live ? (live as WorkerHost) : null;
  }

  async handleCapitalistChat(ctx: BoardCtx): Promise<void> {
    // 请求体由入口按路由声明的上限级别读取，处理器直接使用。
    const body = (ctx.body ?? {}) as ChatTurnBody;
    const askedThread = ParseUtils.asText(body.thread) ?? "";
    const sink: ChatSink = {
      head: (): void => {
        // 逐字回放要按事件流下发；缺少响应头时，浏览器会缓冲到响应结束才渲染。
        ctx.res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
      },
      data: (obj: unknown): void => {
        try {
          ctx.res.write(`data: ${JSON.stringify(obj)}\n\n`);
        } catch {
        }
      },
      end: (): void => {
        ctx.res.end();
      },
    };
    const input = {
      root: ctx.opts.root,
      body,
      host: ChatApi.of().chatHostOf(ctx.opts.root),
      ...(ctx.opts.token ? {token: ctx.opts.token} : {}),
    };
    // 指定会话时不与其他请求共享，无需排队；否则按监工对话单通道串行。
    if (askedThread) await ChatTurnService.of().runChatTurn(input, sink, new AbortController().signal);
    else await CommandRouterService.of().serializeSupervisorChat((signal) => ChatTurnService.of().runChatTurn(input, sink, signal));
  }
}


// 路由表项：路径与准入条件集中在文件末尾，分发表的顺序由 http.ts 的 boardRoutes 决定。
export const handleCapitalistChatRoute: RouteDef = {
  path: "/api/capitalist-chat",
  exact: true,
  method: "POST",
  localOnly: "all",
  body: "prose",
  handler: ChatApi.of().handleCapitalistChat
};
