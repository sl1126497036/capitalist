/** 看板与回报流水命令：`board` 启动 HTTP 服务（Ctrl-C 结束），`--json` 输出一次快照，`feed` 获取事件流水。
 *  两者共用 `supervisor/board` 的投影函数，不自己读文件，避免接口与命令行给出两种规则。 */

import {CommandArgs, type Parsed} from "../CommandArgs";
import {CommandContext} from "./CommandContext";
import {OutputUtils} from "../../../kernel/util/OutputUtils";
import {ClockUtils} from "../../../kernel/util/ClockUtils";

export class BoardCommand {
  private static instance: BoardCommand | null = null;

  static of(): BoardCommand {
    return (BoardCommand.instance ??= new BoardCommand());
  }

  /**
   * 看板。
   *
   * 服务仅存在于当前进程：按 Ctrl-C 结束 `capitalist board` 后面板将无法访问。无人维护的常驻面板
   * 比没有面板更容易造成误导。
   */
  async cmdBoard(p: Parsed): Promise<number> {
    const root = CommandContext.of().rootOrDie(p);
    const {BoardServer} = await import("../../board/BoardServer");

    if (CommandArgs.of().flagBool(p, "json")) {
      OutputUtils.write(BoardServer.of().snapshotJson(root));
      return 0;
    }

    const port = CommandArgs.of().flagNumber(p, "port");
    const served = await BoardServer.of().serveBoard({
      root,
      port,
      host: CommandArgs.of().flagString(p, "host"),
      newKey: p.flags["new-key"] === true || p.flags["new-key"] === "true",
      secure: CommandArgs.of().flagBool(p, "secure"),
      out: (s) => OutputUtils.write(`${s}\n`),
    });

    OutputUtils.write(`[看板] ${served.url}  任务根 ${root}\n`);
    OutputUtils.write("[看板] 页面按间隔轮询状态；Ctrl-C 结束\n");

    // 在前台阻塞，直到进程收到结束信号：serveBoard 返回的 server 自行维持事件循环，
    // 用一个不 resolve 的 promise 阻止 main() 退出并终止服务。
    await new Promise<void>((resolve) => {
      const stop = (): void => {
        served.close();
        resolve();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      served.server.once("close", () => resolve());
    });
    return 0;
  }

  // 回报流水：按工作进程的执行记录输出，供终端或其他调用方轮询。
  async cmdFeed(p: Parsed): Promise<number> {
    const root = CommandContext.of().rootOrDie(p);
    const limit = Math.max(1, Math.min(Math.floor(CommandArgs.of().flagNumber(p, "limit") ?? 20), 200));
    const {MessageSnapshotService} = await import("../../../service/board/message/MessageSnapshotService");
    const feed = MessageSnapshotService.of().buildFeed(root, limit);

    if (CommandArgs.of().flagBool(p, "json")) {
      OutputUtils.writeJson(feed);
      return 0;
    }

    if (feed.length === 0) {
      OutputUtils.write("暂无回报流水。\n");
      return 0;
    }
    for (const e of feed) {
      // 按本地时间显示，不使用 ISO 原串（UTC，与界面上其他时间相差 8 小时）。见 core/clock.ts。
      OutputUtils.write(`${ClockUtils.clockOf(e.at)}  ${e.text}\n`);
    }
    return 0;
  }
}
