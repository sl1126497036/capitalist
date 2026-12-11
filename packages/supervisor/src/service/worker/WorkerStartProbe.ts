/** 启动后的静默自检：进程未进入会话时补一条诊断，写明存活、日志增量与参数规模。 */

import type {ChildProcess} from "node:child_process";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {WorkerFilesModel} from "../../model/record/WorkerFilesModel";

export class WorkerStartProbe {
  private static instance: WorkerStartProbe | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): WorkerStartProbe {
    return (WorkerStartProbe.instance ??= new WorkerStartProbe());
  }

  /**
   * 启动一个工作进程，输出直接写入 `workers/<id>.log`。
   * 监工不解析工作进程的自然语言输出，只接受写回 `.capitalist/` 的结构化结果（report / ask / block）；解析 stdout 会将判定与措辞绑定。
   */

  // 自检等待时长；测试可用环境变量压缩。
  silentStartProbeMs(): number {
    const raw = Number(process.env.CAPITALIST_SILENT_PROBE_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 25_000;
  }

  // 日志相对启动时的增量字节；读取失败时按 0 处理。
  logGrowth(log: string, baseline: number): number {
    try {
      return Math.max(0, WorkerFilesModel.of().size(log) - baseline);
    } catch {
      return 0;
    }
  }

  /**
   * 启动后的静默自检：非交互模式下的失败常无输出或仅以退出码 0 结束，监工只能看到心跳超时，无法区分端口冲突、认证失效与单例锁冲突。
   * 固定时长后日志正文仍为空时，补记一条诊断，写入进程存活、日志增量、argv 规模与是否含换行、令牌是否注入等事实。
   */
  watchSilentStart(
    log: string,
    baseline: number,
    child: ChildProcess,
    args: string[],
    env: NodeJS.ProcessEnv,
  ): NodeJS.Timeout {
    const delayMs = this.silentStartProbeMs();
    const timer = setTimeout(() => {
      if (this.logGrowth(log, baseline) > 0) return; // 已有正文，CLI 已进入会话

      const pid = child.pid ?? 0;
      const argvChars = args.reduce((n, a) => n + a.length, 0);
      const multiline = args.some((a) => a.includes("\n") || a.includes("\r"));
      const hasToken = Object.keys(env).some((k) => k.endsWith("_TOKEN") && !!env[k]);

      const lines = [
        `[silent] 启动后 ${Math.round(delayMs / 1000)} 秒，日志仍无正文，工作进程未进入会话`,
        // `child.pid` 缺失时 pid 为 0，存活判定按“已退出”处理：未取得 pid 即表示未启动。
        `[silent] 进程${pid}${ProcessStore.of().pidAlive(pid) ? "仍存活" : "已退出"}，日志增量 0 字节`,
        `[silent] 参数 ${args.length} 项，共 ${argvChars} 字符，${multiline ? "含换行" : "不含换行"}`,
        `[silent] 令牌变量${hasToken ? "已注入" : "未注入"}`,
        "",
      ];
      try {
        WorkerFilesModel.of().append(log, lines.join("\n"));
      } catch {
        // 日志写入失败不影响工作进程
      }
    }, delayMs);
    // 自检不阻塞监工退出。
    if (typeof timer.unref === "function") timer.unref();
    return timer;
  }
}
