export class ActionLogService {
  private static instance: ActionLogService | null = null;

  static of(): ActionLogService {
    return (ActionLogService.instance ??= new ActionLogService());
  }

  /** 运行期细节默认不输出到控制台：控制台只保留状态行（running 及随后的停派原因），逐条追踪请用 `--verbose` 或
   *  `CAPITALIST_VERBOSE=1`。事件本身照常写入记录与日志文件，本处仅负责终端输出。 */
  detail(s: string): void {
    if (process.env.CAPITALIST_VERBOSE !== "1") return;
    process.stdout.write(`${s}\n`);
  }
}
