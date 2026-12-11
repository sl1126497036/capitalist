/**
 * 已移除命令的占位：`auth` 曾用于导出令牌，现在只保留一句说明。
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
}
