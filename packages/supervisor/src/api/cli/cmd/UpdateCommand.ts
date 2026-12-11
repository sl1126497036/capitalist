/**
 * `check-update`：升级提示的唯一出口。结论来自缓存或联网，两种来源在输出里要能分辨。
 */

import {Lang} from "../../../kernel/Lang";
import {CommandArgs, type Parsed} from "../CommandArgs";
import {OutputUtils} from "../../../kernel/util/OutputUtils";
import {VERSION} from "../HelpText";

export class UpdateCommand {
  private static instance: UpdateCommand | null = null;

  static of(): UpdateCommand {
    return (UpdateCommand.instance ??= new UpdateCommand());
  }

  // 比对本地版本与 npm 上的最新版：默认只读上次的缓存，`--force` 才联网。
  async cmdCheckUpdate(p: Parsed): Promise<number> {
    const {UpdateCheckService} = await import("../../../service/UpdateCheckService");
    const r = await UpdateCheckService.of().checkUpdate(VERSION, {force: CommandArgs.of().flagBool(p, "force")});
    if (!r.ok) {
      OutputUtils.write(`${r.message}\n`);
      return 1;
    }
    OutputUtils.write(Lang.of().t(`Local version  ${r.status.local}\n`, `本地版本  ${r.status.local}\n`));
    OutputUtils.write(Lang.of().t(`Latest on npm ${r.status.latest}\n`, `npm 最新版本 ${r.status.latest}\n`));
    if (r.status.outdated) {
      OutputUtils.write(Lang.of().t(`\nNew version available. Upgrade: npm i -g capitalist\n`, `\n有新版本。升级：npm i -g capitalist\n`));
      OutputUtils.write(Lang.of().t(`After upgrading, rerun capitalist install: the hook records the absolute path of the entry script.\n`, `升级后重新执行 capitalist install：hook 记录的是入口脚本的绝对路径。\n`));
    } else {
      OutputUtils.write(Lang.of().t(`\nUp to date.\n`, `\n已是最新版本。\n`));
    }
    if (r.cached) OutputUtils.write(Lang.of().t(`(From cache ${r.status.checkedAt}; use --force to re-check online)\n`, `（结论来自缓存 ${r.status.checkedAt}，使用 --force 重新联网核对）\n`));
    return 0;
  }
}
