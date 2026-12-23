import type {WorkerSession} from "../../ContractGateway";

/**
 * CodeBuddy 的命令行参数片段。
 *
 * 拆出来只为让 impl 描述本身读起来像一份清单：这里回答“哪些开关要加、什么条件下不加”。
 */
export class CodebuddyArgvRules {
  private static instance: CodebuddyArgvRules | null = null;

  static of(): CodebuddyArgvRules {
    return (CodebuddyArgvRules.instance ??= new CodebuddyArgvRules());
  }

  /**
   * 会话续载参数。
   *
   * 续接已存在会话用 `--resume <id>`，沿用该会话历史；首次或换代用 `--session-id <id>` 为新会话指定 id。
   * 宿主对“已存在的同 id 再次传 `--session-id`”的处理随版本变化（2026-12 干净对照实测：当前版本会加载该 id 的历史），
   * 因此 capitalist 换代一律生成尚未使用的新 UUID，只有真正续接（同任务重派、暂停恢复、未换代）才走 `--resume`，
   * 不依赖重复 `--session-id` 的宿主侧语义。
   */
  sessionArgs(session?: WorkerSession): string[] {
    if (!session) return [];
    return session.resume ? ["--resume", session.id] : ["--session-id", session.id];
  }

  /**
   * 实时输出开关。
   *
   * 默认的 `--output-format text` 只在会话结束输出一段总结：执行 70 分钟的工作进程，日志里只有宿主
   * 的运维行，看板没有过程可看，用户也无法判断工作进程是否确实在推进或已阻塞。
   * `stream-json` 将每个 assistant 消息、每次工具调用按行实时输出，看板才有过程可看。
   *
   * 设 `CAPITALIST_WORKER_STREAM=0` 可关闭流式输出；解析不出格式时改用纯文本。
   */
  streamArgs(): string[] {
    return process.env.CAPITALIST_WORKER_STREAM === "0" ? [] : ["--output-format", "stream-json"];
  }

  // 推理强度参数。空值不传，使用 CLI 默认值，不写入推测的推理强度。
  effortFlags(effort?: string): string[] {
    const lv = String(effort ?? "").trim().toLowerCase();
    return lv ? ["--effort", lv] : [];
  }

  // 调试参数：默认开启。
  debugArgs(): string[] {
    return process.env.CAPITALIST_WORKER_DEBUG === "0" ? [] : ["-d"];
  }
}
