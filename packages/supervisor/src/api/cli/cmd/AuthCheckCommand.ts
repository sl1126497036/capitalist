/** 登录态检查：一次执行给出宿主、通道结论与令牌来源，只输出一句简要提示，不写任务数据、不改状态。
 *  结论以探测为准（依工作进程的环境与令牌执行，通过即代表派单与对话可用）；不读宿主持久化凭据，也不判断凭据文件状态。 */

import {spawnSync} from "node:child_process";
import {TextUtils} from "../../../kernel/util/TextUtils";


import {PathsModel} from "../../../model/record/PathsModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {AgentRegistry} from "../../../adapter/agent/AgentRegistry";
import {FaultService} from "../../../service/channel/FaultService";
import {OfficialTokenService} from "../../../service/channel/OfficialTokenService";
import {WorkerCommand} from "../../../service/worker/WorkerCommand";
import {type WorkerHost} from "../../../service/worker/WorkerHandle";
import {CommandArgs, type Parsed} from "../CommandArgs";
import {OutputUtils} from "../../../kernel/util/OutputUtils";


// 探测提示：只用于取得通道结论。

// 本文件的阈值。调整参数只需修改 `LIMITS` 常量。
const LIMITS = Object.freeze({
  // 探测上限。正常往返数秒；超时按通道不可用处理。
  probeTimeoutMs: 60_000,
  // 原文保留长度。
  rawLimit: 200,
});


const PROBE_PROMPT = "ok";

type ProbeKind = "ok" | "auth" | "quota" | "timeout" | "error" | "missing" | "skipped";


interface ProbeResult {
  kind: ProbeKind;
  // 失败时的原文摘要，供人工核对；成功时为空。
  raw: string;
}


const KIND_LABEL: Record<ProbeKind, string> = {
  ok: "通过",
  auth: "失败：Authentication required",
  quota: "失败：额度耗尽",
  timeout: "失败：超时",
  error: "失败",
  missing: "未找到可执行文件",
  skipped: "跳过（--no-probe）",
};

export class AuthCheckCommand {
  private static instance: AuthCheckCommand | null = null;

  static of(): AuthCheckCommand {
    return (AuthCheckCommand.instance ??= new AuthCheckCommand());
  }

  /**
   * 探测用的子进程环境。
   *
   * 与工作进程和对话通道采用相同规则：宿主声明了令牌变量且令牌可用时写入，探测反映的才是实际
   * 使用的通道。读不到令牌时按原样探测，结论依然有效。
   */
  private probeEnv(host: WorkerHost): Record<string, string> {
    const env = WorkerCommand.of().workerEnv();
    const authVar = AgentRegistry.of().byId(host)?.worker?.authEnvVar;
    if (!authVar) return env;
    const token = OfficialTokenService.of().officialAccessToken();
    if (token) env[authVar] = token;
    return env;
  }

  private probeHost(host: WorkerHost): ProbeResult {
    const bin = WorkerCommand.of().findBin(host);
    if (!bin) return {kind: "missing", raw: ""};
    const win = process.platform === "win32";
    const args = ["-p", PROBE_PROMPT, "--output-format", "text"];
    let r;
    try {
      r = spawnSync(bin, args, {
        encoding: "utf8",
        timeout: LIMITS.probeTimeoutMs,
        windowsHide: true,
        shell: win,
        env: AuthCheckCommand.of().probeEnv(host),
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (err) {
      return {kind: "error", raw: TextUtils.errText(err).slice(0, LIMITS.rawLimit)};
    }
    const raw = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
    const brief = raw.slice(0, LIMITS.rawLimit);
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") return {kind: "timeout", raw: brief};
    /*
     * 探测输出是诊断，按 `diag` 作用域交给唯一入口判定，命中即给出结论。
     * 两者均不命中时再看退出码与正文，避免将限流说明误报成探测失败原因。
     */
    const fault = FaultService.of().judgeFault("diag", raw);
    if (fault === "auth") return {kind: "auth", raw: brief};
    if (fault === "quota") return {kind: "quota", raw: brief};
    if (r.status === 0 && String(r.stdout ?? "").trim().length > 0) return {kind: "ok", raw: ""};
    return {kind: "error", raw: brief || `退出码 ${String(r.status ?? "-")}`};
  }

  /**
   * 认证被拒时的结论。
   *
   * 令牌可用仍被拒说明令牌过期或无权，令牌缺失说明尚未登录。两种情况均指向同一条命令：
   * 在宿主中重新登录。
   */
  private verdictOfAuth(tokenHeld: boolean): { verdict: string; action: string } {
    if (tokenHeld) {
      return {
        verdict: "宿主拒绝认证：令牌无效或已过期。",
        action: "在宿主中重新登录，随后重启监工。",
      };
    }
    return {
      verdict: "宿主未认证：未取得访问令牌。",
      action: "在宿主 CLI 中完成登录，随后重启监工。",
    };
  }

  // 复现探测用的完整命令：与命令内部实际执行的参数一致，便于人工核对。
  private probeCommand(host: string): string {
    return `${host} -p ${PROBE_PROMPT} --output-format text`;
  }

  private verdictOfProbe(
    kind: ProbeKind,
    host: string,
    tokenHeld: boolean,
  ): { verdict: string; action: string } {
    switch (kind) {
      case "ok":
        return {
          verdict: "登录态可用。",
          /*
           * 探测带的是当前可用的令牌，与实际派单规则一致。令牌来自启动命令的读取结果，
           * 已写入环境；监工若未持有，说明启动时的读取被拒，需要重新执行并在弹窗中授权。
           */
          action: tokenHeld
            ? ""
            : "监工未持有令牌：重新执行启动命令，在授权弹窗中选择“本次会话内始终允许”。",
        };
      case "auth":
        return AuthCheckCommand.of().verdictOfAuth(tokenHeld);
      case "quota":
        return {verdict: "通道额度耗尽。", action: "等待额度恢复后重试。"};
      case "timeout":
        return {
          verdict: "探测超时，通道不可用。",
          action: `先直接执行命令核对耗时：${AuthCheckCommand.of().probeCommand(host)}。若同样超时，说明与登录态无关，请检查项目 hook 与所在卷的启动开销。`,
        };
      case "missing":
        return {verdict: `未找到 ${host} 可执行文件。`, action: "安装宿主 CLI，或用 --agent 指定。"};
      default:
        return {
          verdict: "探测失败，未取得登录结论。",
          action: `按上方原文核对，或执行命令复现：${AuthCheckCommand.of().probeCommand(host)}`,
        };
    }
  }

  // 登录态检查。可用时退出码 0，其余 1。
  cmdAuthCheck(p: Parsed): number {
    const explicit = String(CommandArgs.of().flagString(p, "agent") ?? "").trim();
    const root = String(CommandArgs.of().flagString(p, "root") ?? PathsModel.of().findRoot() ?? "");
    let rec: ReturnType<SupervisorRecordModel["loadSupervisor"]> = null;
    if (root) {
      try {
        rec = SupervisorRecordModel.of().loadSupervisor(root);
      } catch {
        rec = null;
      }
    }

    /*
     * 宿主取值顺序：显式声明 -> 监工记录里的工作进程宿主 -> 环境探测。
     * 新任务根没有监工记录，按探测结果判定，避免在安装后的第一个目录里报“未指定宿主”。
     * 不在本命令里做同族替换：检查的目标是用户实际使用的入口。
     */
    const host = (explicit || String(rec?.worker_host ?? "").trim() || WorkerCommand.of().detectWorkerHost() || "") as WorkerHost;
    if (!host) {
      OutputUtils.write("未指定宿主。请使用 --agent 指定，或在任务根内执行。\n");
      return 1;
    }

    const skipProbe = CommandArgs.of().flagBool(p, "no-probe");
    const result: ProbeResult = skipProbe ? {kind: "skipped", raw: ""} : AuthCheckCommand.of().probeHost(host);
    // 监工是否持有启动时传入的令牌；只读有无，值从不落盘。
    const tokenHeld = rec?.token_injected === true;
    const {verdict, action} = skipProbe
      ? {
        verdict: "未做通道探测，登录态未判定。",
        action: "请去掉 --no-probe 后重新执行。",
      }
      : AuthCheckCommand.of().verdictOfProbe(result.kind, host, tokenHeld);

    const ok = result.kind === "ok";

    if (CommandArgs.of().flagBool(p, "json")) {
      OutputUtils.writeJson({
        host,
        supervisor_host: String(rec?.host ?? ""),
        supervisor_token: tokenHeld,
        probe: result.kind,
        verdict,
        action,
        ok,
      });
      return ok ? 0 : 1;
    }

    const lines: string[] = [`宿主 ${host}`];
    if (rec) lines.push(`监工宿主 ${String(rec.host ?? "")}，工作进程 ${host}`);
    lines.push(`探测 ${KIND_LABEL[result.kind]}`);
    if (result.raw) lines.push(`原文 ${result.raw.replace(/\s+/g, " ").trim()}`);
    const authVar = AgentRegistry.of().byId(host)?.worker?.authEnvVar;
    if (authVar && !skipProbe) {
      const source = OfficialTokenService.of().officialTokenSource();
      const where =
        source === "env" ? "启动时取到，已随环境传入"
          : source === "host" ? "宿主登录态，仅内存"
            : "未取到";
      lines.push(`令牌 ${where}（写入 ${authVar}）`);
    }
    if (rec) {
      lines.push(`监工令牌 ${tokenHeld ? "已持有（仅内存）" : "未持有：派单与对话会报登录失败"}`);
    }
    lines.push(`结论 ${verdict}`);
    if (action) lines.push(`处理 ${action}`);
    OutputUtils.write(`${lines.join("\n")}\n`);
    return ok ? 0 : 1;
  }
}
