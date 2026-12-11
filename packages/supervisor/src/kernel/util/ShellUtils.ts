// 命令行拼装的公共动作：交给 `shell` 执行前按 Windows 命令行规则加引号。

export class ShellUtils {
  /** 空串加引号；含空白或 shell 元字符时整体加引号，内部双引号按两个写。 */
  static quoteArg(a: string): string {
    if (a === "") return '""';
    if (!/[\s"&|<>^()%!]/.test(a)) return a;
    return `"${a.replace(/"/g, '""')}"`;
  }
}
