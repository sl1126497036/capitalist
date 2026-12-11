/**
 * npm 安装后的收尾，分两种情形：
 *  1、尚未接入：只打印下一步，不写任何宿主配置（写入后会使机器上每个项目的每次工具调用均启动进程）；
 *  2、已经接入：只刷新手册正文，不改动 hook 配置，幂等。
 *  失败时不改变退出码。
 *  */

import {existsSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {TextUtils} from "../../kernel/util/TextUtils";


import {AgentRegistry} from "../../adapter/agent/AgentRegistry";
import {InstallRunner} from "../../adapter/install/InstallRunner";


// 手册目录名，与安装器安装时的目录名一致。
const SKILL_NAME = "capitalist";

export class PostinstallCommand {
  private static instance: PostinstallCommand | null = null;

  static of(): PostinstallCommand {
    return (PostinstallCommand.instance ??= new PostinstallCommand());
  }

  async main(): Promise<void> {
    const installed = AgentRegistry.of().all().filter((impl) =>
      existsSync(join(homedir(), impl.configDir, "skills", SKILL_NAME, "SKILL.md")),
    );

    if (installed.length === 0) {
      process.stdout.write(
        "capitalist：下一步执行 capitalist install，选择要接入的宿主。\n",
      );
      return;
    }

    try {
      const res = InstallRunner.of().ensureSkillManual(installed, false);
      for (const p of res.placed) {
        process.stdout.write(`capitalist：监工手册已更新 ${p}\n`);
      }
      for (const f of res.failed) {
        process.stderr.write(`capitalist：监工手册更新失败 ${f}\n`);
      }
      if (res.placed.length > 0) {
        process.stdout.write(
          "capitalist：hook 配置未改动；需要更换接入宿主时执行 capitalist install。\n",
        );
      }
    } catch (err) {
      const reason = TextUtils.errText(err);
      process.stderr.write(
        `capitalist：监工手册更新失败 ${reason}；执行 capitalist install 可重试。\n`,
      );
    }
  }
}


PostinstallCommand.of().main().catch(() => {
  // 包已装好，收尾失败不应导致 npm install 失败
});
