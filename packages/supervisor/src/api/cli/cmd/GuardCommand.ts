/**
 * `guard`：内部命令，由监工启动，只检查监工的 pid，不做业务判断。
 */

import {ParseUtils} from "../../../kernel/util/ParseUtils";
import {Lang} from "../../../kernel/Lang";
import {type Parsed} from "../CommandArgs";
import {OutputUtils} from "../../../kernel/util/OutputUtils";

export class GuardCommand {
  private static instance: GuardCommand | null = null;

  static of(): GuardCommand {
    return (GuardCommand.instance ??= new GuardCommand());
  }

  // 内部命令：监工被强制终止后清理所启动的工作进程；常驻，不返回。
  async cmdGuard(p: Parsed): Promise<number> {
    const gRoot = p.positional[0] ?? "";
    const gPid = ParseUtils.asNumber(p.positional[1]);
    if (!gRoot || gPid === undefined || !Number.isInteger(gPid) || gPid <= 0) {
      return OutputUtils.die(Lang.of().t("Usage: capitalist guard <root> <capitalist-pid> (internal; started by the supervisor)", "用法：capitalist guard <root> <capitalist-pid>（内部命令，由监工自动拉起）"));
    }
    const {WorkerGuardService} = await import("../../../service/worker/WorkerGuardService");
    WorkerGuardService.of().runGuard(gRoot, gPid);
    // 常驻：main() 一 resolve，入口就会 process.exit，守护进程需拦截进程退出。
    return await new Promise<number>(() => {
    });
  }
}
