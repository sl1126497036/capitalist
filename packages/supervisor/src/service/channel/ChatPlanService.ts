/**
 * 对话通道的调用装配：选宿主、拼环境与参数、解析入口。
 *
 * 一次性通道与流式通道共用这一份，避免两处各自装配后规则分叉（输出协议是唯一差异）。
 */

import {HostDetectGateway} from "../../adapter/agent/HostDetectGateway";
import {createServer} from "node:net";
import {ShellUtils} from "../../kernel/util/ShellUtils";
import {dirname} from "node:path";


import {DEFAULT_SUPERVISOR_CHAT_HOST} from "../../adapter/agent/impl/shared/HostHints";
import {AgentRegistry} from "../../adapter/agent/AgentRegistry";
import {WorkerCommand} from "../worker/WorkerCommand";
import {type WorkerHost} from "../worker/WorkerHandle";
import {ModelPolicyService} from "../judge/ModelPolicyService";
import {LedgerModel} from "../../model/record/LedgerModel";
import {OfficialTokenService} from "./OfficialTokenService";
import type {AskModelOptions} from "./ChatTypes";


// 本文件的阈值。调参只改这里。
export const LIMITS = Object.freeze({
  // 默认空闲超时（5 分钟）。CLI 冷启动与长思考期间可能长时间无输出，不宜按秒级判定卡死。
  defaultTimeoutMs: 300_000,
  // 总时长上限（20 分钟）：防止进程持续输出但永不结束。
  defaultMaxMs: 20 * 60_000,
});


// 本模块的可变状态。模块外不可见。
const state = {
  /**
   * CLI 每次占用一个本地端口。端口被占用时进程既不报错也不退出，无输出地挂起直到空闲超时，
   * 因此端口需经试绑定确认可用。
   */
  portCursor: 52_000,
};


// 一次调用的完整装配：宿主、环境、可执行入口与参数。
export interface Invocation {
  host: WorkerHost;
  entry: { bin: string; preArgs: string[]; shell: boolean };
  // 未转义的参数，诊断日志按原文留档，便于比对实际下发的开关。
  args: string[];
  argv: string[];
  env: NodeJS.ProcessEnv;
}


export type PlanResult = { ok: true; inv: Invocation } | { ok: false; text: string };

export class ChatPlanService {
  private static instance: ChatPlanService | null = null;

  static of(): ChatPlanService {
    return (ChatPlanService.instance ??= new ChatPlanService());
  }

  /**
   * 将宿主令牌写入子进程环境：调用方传入的令牌优先，其次宿主登录态。
   * 监工读登录态文件常被授权拦截且失败无报错，会表现为认证失败；令牌只写入本次环境，不写入磁盘。
   */
  injectOfficialToken(env: NodeJS.ProcessEnv, host: WorkerHost, explicit?: string): void {
    if (!OfficialTokenService.of().tokenInjectionEnabled()) return;
    const authVar = AgentRegistry.of().byId(host)?.worker?.authEnvVar;
    if (!authVar) return;
    const token = (explicit ?? "").trim() || OfficialTokenService.of().officialAccessToken();
    if (token) env[authVar] = token;
  }

  /**
   * 对话通道用哪个 CLI：声明的宿主 -> 同族宿主 -> 常量默认值，逐个验证本机存在可执行文件。
   * 只取声明了 `worker.detectPriority` 的宿主：桌面端无 `-p` 入口，选中这类宿主只会无输出挂起直到超时。
   */
  resolveChatHost(explicit?: WorkerHost): WorkerHost {
    const cur = HostDetectGateway.of().currentHost();
    const start = explicit ?? ((cur ? (AgentRegistry.of().byId(cur)?.worker?.key ?? cur) : "") as WorkerHost | "");
    const chain: WorkerHost[] = [];
    if (start) {
      if (WorkerCommand.of().workerImpl(start)?.worker?.detectPriority !== undefined) chain.push(start);
      for (const s of AgentRegistry.of().siblings(String(start))) {
        if (s.worker?.key && s.worker.detectPriority !== undefined) chain.push(s.worker.key as WorkerHost);
      }
    }
    for (const key of chain) {
      if (WorkerCommand.of().findBin(key)) return key;
    }
    // 同族无可用入口时回到常量默认值：由 askModel 按“找不到可执行文件”报错，不使用桌面端入口。
    return chain[0] ?? (DEFAULT_SUPERVISOR_CHAT_HOST as WorkerHost);
  }

  /**
   * 将宿主 CLI 解析成可执行入口：impl 声明了 `program` 时用直连入口，脚本入口交给当前 node。
   * Windows 的 `.cmd` 包装脚本经 shell 会重切分词，`shell` 标记是否必须经 shell 启动。
   */
  entryOf(host: WorkerHost, located: string): { bin: string; preArgs: string[]; shell: boolean } {
    const program =
      WorkerCommand.of().workerImpl(host)?.worker?.program?.({
        bin: located,
        dir: dirname(located),
        platform: process.platform,
      }) ?? null;
    let bin = program?.bin ?? located;
    let preArgs = program?.args ?? [];
    if (/\.(?:js|cjs|mjs)$/i.test(bin)) {
      preArgs = [bin, ...preArgs];
      bin = process.execPath;
    }
    return {bin, preArgs, shell: WorkerCommand.of().needsShell(bin, host)};
  }

  /**
   * 将参数整理成可传给子进程的数组；经 shell 启动时逐项转义。
   * 提示词含换行时返回 null：`cmd.exe` 与 PowerShell 均以换行分隔命令，转义也无法恢复。
   */
  argvOf(entry: { preArgs: string[]; shell: boolean }, args: string[]): string[] | null {
    const raw = [...entry.preArgs, ...args];
    if (!entry.shell) return raw;
    if (raw.some((a) => /[\r\n]/.test(a))) return null;
    return raw.map((a) => ShellUtils.quoteArg(a));
  }

  /**
   * 模型由 `resolveModel` 决定：未指定用平台默认模型，指定禁用模型时回落默认并记 `model_denied` 事件。
   * 模型策略与工作进程侧共用同一份实现，两端规则一致。
   */
  modelFor(host: WorkerHost, opts: AskModelOptions): string | undefined {
    const pick = ModelPolicyService.of().resolveModel({root: opts.cwd, host, wanted: opts.model});
    if (pick.denied && opts.cwd) {
      LedgerModel.of().recordEvent(opts.cwd, "model_denied", {
        scope: "capitalist",
        wanted: pick.denied,
        used: pick.model ?? "",
        why: pick.why,
      });
    }
    return pick.model;
  }

  // 试绑定 127.0.0.1:<port>，能绑上即视为可用；随即释放，交给 CLI 去绑。
  private portFree(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const srv = createServer();
      srv.once("error", () => resolve(false));
      srv.once("listening", () => srv.close(() => resolve(true)));
      srv.listen(port, "127.0.0.1");
    });
  }

  async nextPort(): Promise<number> {
    for (let i = 0; i < 64; i += 1) {
      state.portCursor += 1;
      if (state.portCursor > 59_000) state.portCursor = 52_000;
      if (await ChatPlanService.of().portFree(state.portCursor)) return state.portCursor;
    }
    // 异常分支：极少发生。返回当前游标值，由 CLI 决定后续结果，不再无限等待。
    return state.portCursor;
  }

  /**
   * 推理强度参数由 impl 的 `effortArgs` 生成；宿主未声明该能力时返回空数组，不传未识别的参数。
   */
  effortArgsOf(host: WorkerHost, effort?: string): string[] {
    const level = String(effort ?? "").trim().toLowerCase();
    if (!level) return [];
    return WorkerCommand.of().workerImpl(host)?.worker?.effortArgs?.(level) ?? [];
  }

  /**
   * 拼出一次模型调用的全部前置条件；任一环节不可用就返回可直接展示的失败文案。
   *
   * `format` 是两条通道唯一的差异：一次性通道要整段 `text`，流式通道要 `stream-json` 并带分片。
   */
  async planInvocation(opts: AskModelOptions, format: "text" | "stream-json"): Promise<PlanResult> {
    const host = ChatPlanService.of().resolveChatHost(opts.host);
    const bin = WorkerCommand.of().findBin(host);
    if (!bin) return {ok: false, text: `找不到 ${host} 可执行文件，对话通道不可用`};
    const env = WorkerCommand.of().workerEnv();
    ChatPlanService.of().injectOfficialToken(env, host, opts.token);
    const args = await ChatPlanService.of().argsOf(host, opts, format);
    const entry = ChatPlanService.of().entryOf(host, bin);
    const argv = ChatPlanService.of().argvOf(entry, args);
    if (!argv) {
      return {ok: false, text: "无法传递带换行的提示词，本次调用已中止：宿主入口不支持换行参数"};
    }
    return {ok: true, inv: {host, entry, args, argv, env}};
  }

  /**
   * 按固定顺序拼参数：提示词经 argv 传入，端口取试绑定可用值，模型与推理强度按宿主能力追加。
   * prompt 不经 stdin：部分宿主的 `-p` 只认位置参数，改用 stdin 会无输出挂起直到超时、退出码仍为 0。
   */
  private async argsOf(
    host: WorkerHost,
    opts: AskModelOptions,
    format: "text" | "stream-json",
  ): Promise<string[]> {
    const model = ChatPlanService.of().modelFor(host, opts);
    const args = [
      "-p",
      opts.prompt,
      "--output-format",
      format,
      ...(format === "stream-json" ? ["--include-partial-messages"] : []),
      "--permission-mode",
      "bypassPermissions",
      "--port",
      String(await ChatPlanService.of().nextPort()),
      ...ChatPlanService.of().effortArgsOf(host, opts.effort),
      ...(model ? ["--model", model] : []),
    ];
    if (opts.sessionId) args.push("--session-id", opts.sessionId);
    return args;
  }
}
