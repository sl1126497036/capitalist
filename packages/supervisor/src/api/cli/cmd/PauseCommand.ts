/**
 * 调度开关命令：全局暂停与恢复。暂停是派单级标记，恢复时一并清除。
 */

import {existsSync} from "node:fs";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {Lang} from "../../../kernel/Lang";
import {PauseModel} from "../../../model/record/PauseModel";
import {PauseService} from "../../../service/loop/PauseService";
import {AgentRegistry} from "../../../adapter/agent/AgentRegistry";
import {CommandArgs, type Parsed} from "../CommandArgs";
import {CommandContext} from "./CommandContext";
import {ClockUtils} from "../../../kernel/util/ClockUtils";
import {OutputUtils} from "../../../kernel/util/OutputUtils";

export class PauseCommand {
  private static instance: PauseCommand | null = null;

  static of(): PauseCommand {
    return (PauseCommand.instance ??= new PauseCommand());
  }

  // 手动暂停调度：门闩一律落盘，答复按本次冻结了什么分三种。
  cmdPause(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    CommandContext.of().loadOrDie(root);
    const reason = (CommandArgs.of().flagString(p, "reason") ?? CommandArgs.of().positionalText(p) ?? "").trim();
    let rec;
    try {
      rec = PauseService.of().pauseAll(root, "user", reason);
    } catch (err) {
      OutputUtils.die(Lang.of().t(`Failed to write the pause file: ${TextUtils.errText(err)}`, `暂停状态写入失败：${TextUtils.errText(err)}`));
    }
    const head = rec.phase === "marked"
      ? Lang.of().t(`Paused: ${rec.marked} unfinished dispatches set to paused (since ${ClockUtils.dateTimeOf(rec.at)}; reason: ${rec.reason}).\n`,
        `调度暂停中：${rec.marked} 个未结派单已暂停（自 ${ClockUtils.dateTimeOf(rec.at)} 起，原因：${rec.reason}）。\n`)
      : rec.phase === "idle"
        ? Lang.of().t("Paused: no unfinished dispatch now; dispatches created from now on queue as paused.\n",
          "调度暂停中：当前无未结派单，之后新建的派单以暂停状态入列。\n")
        : Lang.of().t(`Already paused since ${ClockUtils.dateTimeOf(rec.at)} (reason: ${rec.reason}).\n`,
          `调度此前已暂停（自 ${ClockUtils.dateTimeOf(rec.at)} 起，原因：${rec.reason}）。\n`);
    OutputUtils.write(head + Lang.of().t(
      `No worker starts from the next round; running workers stop and unfinished dispatches show paused.\n` +
      `Directives, replies and the task tree keep working; new dispatches queue as paused. Resume: capitalist resume\n`,
      `监工从下一轮调度起不再启动新的工作进程；运行中的进程停止，全部未结派单显示暂停中。\n` +
      `指令、回复与任务树照常；暂停期间新建的派单以暂停状态入列。恢复调度：执行 capitalist resume。\n`));
    return 0;
  }

  /**
   * 解除暂停：删除 .capitalist/pause.json，下一轮调度起监工按任务树继续派单。
   *
   * 恢复派单是用户动作。非交互环境（宿主会话代为执行命令）默认拒绝，避免将启动信号
   * 视为用户授权；用户明确要求时通过 `--user` 恢复，看板“恢复调度”按钮调用接口，不经过本命令。
   */
  cmdResume(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    CommandContext.of().loadOrDie(root);
    if (!existsSync(PauseModel.of().pausePath(root))) {
      OutputUtils.write(Lang.of().t("Nothing is paused; nothing to resume.\n", "当前没有处于暂停状态，无需恢复。\n"));
      return 0;
    }
    const byUser = CommandArgs.of().flagBool(p, "user");
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!byUser && !interactive) {
      OutputUtils.write(
        Lang.of().t(
          "Resuming requires a user action.\n" +
          "Not in an interactive terminal, so the pause stays and the queue is kept.\n" +
          "To resume explicitly: capitalist resume --user, or click resume on the board.\n",
          "拒绝：恢复派单需要用户动作。\n" +
          "当前不在交互终端（命令由宿主会话代为执行），按启动规则保持暂停，队列原样保留。\n" +
          "用户明确要求恢复时：capitalist resume --user；或在看板点击“恢复调度”。\n",
        ),
      );
      return 1;
    }
    const outcome = PauseService.of().resumeAll(root, byUser ? "user(--user)" : "user(tty)");
    if (!outcome.ok) {
      OutputUtils.die(Lang.of().t(`Failed to remove the pause file: ${outcome.error ?? ""}`, `暂停状态删除失败：${outcome.error ?? ""}`));
    }
    OutputUtils.write(
      Lang.of().t(
        "Resumed: from the next round dispatching starts again; only manually created dispatches run, none are auto-created.\n" +
        `Unfinished dispatches continue in their original states (${outcome.cleared} released).\n` + (outcome.kept.length ? `${outcome.kept.length} stayed paused because their processes are still running; stop them, then resume again.\n` : ""),
        `已恢复：监工从下一轮调度起恢复派单，只执行派入的派单，不按守卫自动建单。\n` +
        `未完成的派单按原状态继续（${outcome.cleared} 个）。\n` +
        (outcome.kept.length
          ? `另有 ${outcome.kept.length} 个派单的进程未退出，保持暂停；先中断进程再恢复。\n`
          : ""),
      ),
    );
    return 0;
  }
}
