/**
 * 命令缩写表：将短名映射为完整命令名。缩写由 CliMain 在分发前归一，
 * 单命令帮助与工作进程权限判定都按完整名处理；新增缩写不得与命令重名。
 */
export const COMMAND_ALIASES: Record<string, string> = {
  sup: "supervise",
  supstop: "supervise-stop",
  rebuild: "rebuild-root",
  stopw: "stop-worker",
  lcheck: "local-check",
  upcheck: "check-update",
};