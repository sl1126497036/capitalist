/**
 * 已移除命令的占位：`auth` 曾用于导出令牌，`fire` 曾用于发送前的请求体闸，现在各自只保留一句说明。
 */

import {Lang} from "../../../kernel/Lang";
import {OutputUtils} from "../../../kernel/util/OutputUtils";

export class RemovedCommand {
  private static instance: RemovedCommand | null = null;

  static of(): RemovedCommand {
    return (RemovedCommand.instance ??= new RemovedCommand());
  }

  /**
   * 已移除命令的占位实现：只给旧脚本一句可读的说明，不读写任何文件。
   */
  cmdRemoved(): number {
    OutputUtils.write(Lang.of().t("This command was removed: the plugin never stores or reads tokens from disk; auth uses the host credentials read at startup.\n", "命令已移除：插件不在磁盘上保存或读取令牌，认证使用启动时读取的宿主凭证。\n"));
    return 0;
  }

  /**
   * 已移除的请求体闸（`fire`）：红线判定与越界放行已由 `gate` 与 hook 的申请链路承担。
   * 本命令不在命令表里，旧脚本调用时给出替代写法；不执行判定，按失败退出。
   */
  cmdFireRemoved(): number {
    OutputUtils.writeErr(Lang.of().t(
      "This command was removed: capitalist fire\n" +
        "  Use capitalist gate --req <file> for the redline check. Out-of-bounds actions are held by the hook and released via capitalist justify, so the request no longer carries the user's wording.\n" +
        "  The --gap throttle is gone; space out repeated calls yourself.\n",
      "命令已移除：capitalist fire\n" +
        "  红线预检改用 capitalist gate --req <请求文件>。越界动作由 hook 拦下，经 capitalist justify 申请放行，请求里不再需要携带用户授权原话。\n" +
        "  原 --gap 限速一并取消，如需调用间隔，自行控制节奏。\n",
    ));
    return 1;
  }
}
