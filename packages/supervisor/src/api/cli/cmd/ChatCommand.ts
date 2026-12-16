/**
 * 对话与接管命令：`say` 向指定派单追加一条消息，`takeover` / `release` 用于接管与交还分片。
 * `say` 与 `direct` 是同一个实现，名字保留只为兼容旧脚本。
 */

import {join} from "node:path";
import {Lang} from "../../../kernel/Lang";
import {DirectivesService} from "../../../service/loop/DirectivesService";
import {TakeoverService} from "../../../service/loop/TakeoverService";
import {AgentRegistry} from "../../../adapter/agent/AgentRegistry";
import {CommandArgs, type Parsed} from "../CommandArgs";
import {CommandContext} from "./CommandContext";
import {OutputUtils} from "../../../kernel/util/OutputUtils";

export class ChatCommand {
  private static instance: ChatCommand | null = null;

  static of(): ChatCommand {
    return (ChatCommand.instance ??= new ChatCommand());
  }

  cmdSay(p: Parsed): number {
    const text = (CommandArgs.of().positionalText(p) || CommandArgs.of().flagString(p, "text") || "").trim();
    const name = p.cmd === "direct" ? "direct" : "say";
    if (!text) OutputUtils.die(Lang.of().t(`Usage: capitalist ${name} "<text>" [--shard <shard>] [--thread <thread>] [--skills <list>] | capitalist ${name} --help`, `用法：capitalist ${name} "<文本>" [--shard <分片>] [--thread <会话>] [--skills <名单>] | capitalist ${name} --help`));
    if (text.length > 4000) OutputUtils.die(Lang.of().t("Text too long (max 4000 chars)", "文本过长（上限 4000 字）"));
    const root = CommandContext.of().rootOrDie(p);
    const shard = CommandArgs.of().flagString(p, "shard") || null;
    const thread = CommandArgs.of().flagString(p, "thread") || undefined;
    /*
     * `--thread` 是进程（进程号 `2-P1`），`--lane` 是会话（分片名或 `x` 加派生链尾号）。
     *
     * 两者不同：进程是一次性的，退出即作废；会话随任务存续，重派的新进程仍能
     * 认领消息。落错字段会导致消息永久无法被认领（见 core/commands 的 Directive.thread）。
     */
    const lane = CommandArgs.of().flagString(p, "lane") || undefined;
    // 派生链：无分片时用来认领消息，见 core/dispatch/directives.ts 的 directiveMatches。
    const lineage = CommandArgs.of().flagString(p, "lineage") || undefined;
    // 目标派单由看板按工作进程解析后传入，也接受分片名。
    const target = CommandArgs.of().flagString(p, "target") || undefined;
    // 消息标识：看板发送时生成，派单建单时用来回查消息附件。
    const msgId = CommandArgs.of().flagString(p, "msg-id") || undefined;
    // 随消息携带的技能名：与正文技能行同源，界面按所选名单在气泡上出标签。
    const skills = CommandArgs.of().flagList(p, "skills");
    const rec = DirectivesService.of().appendDirective(root, {
      text,
      shard,
      thread,
      lane,
      ...(lineage ? {lineage} : {}),
      ...(target ? {target} : {}),
      ...(msgId ? {msgId} : {}),
      ...(skills.length ? {skills} : {}),
    });
    if (!rec) OutputUtils.die(Lang.of().t("Write failed: .capitalist/ledger/direct.jsonl", "写入失败：.capitalist/ledger/direct.jsonl"));

    const scope = target
      ? Lang.of().t(`dispatch ${target}`, `目标派单 ${target}`)
      : shard
        ? Lang.of().t(`shard ${shard}`, `分片 ${shard}`)
        : thread
          ? Lang.of().t(`worker ${thread}`, `进程 ${thread}`)
          : lane
            ? Lang.of().t(`thread ${lane}`, `会话 ${lane}`)
            : Lang.of().t("any next dispatch", "下次任意派单");
    OutputUtils.write(
      Lang.of().t(`Message registered (${scope}).\n` +
        `A not-yet-started dispatch merges it at launch; a running one receives it from the hook before the next tool call, without interruption.\n` +
        `Delivery marks it used, so it is not injected again; see the direct_inject / direct_deliver events in the ledger.\n`,
        `追加消息已登记（${scope}）。\n` +
        `生效时机：尚未启动的派单在启动时并入原派单；运行中的派单由 hook 在下一次工具调用前送达，不会中断当前进程。\n` +
        `送达即标记已用，不会重复注入；登记与送达可查记录中的 direct_inject / direct_deliver 事件。\n`),
    );
    return 0;
  }

  /**
   * 接管某分片。
   *
   * 接管只改变监工行为：落 `.capitalist/takeover.json`（记 root / shard / at / reason / active），
   * 调度层每轮调度读取该文件，被接管的分片不再自动重派与验收，并非只改界面文案；
   * 也不终止运行中的进程，中断进程请使用 `capitalist stop-worker`。
   */
  cmdTakeover(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const shard = p.positional[0] ?? (CommandArgs.of().flagString(p, "shard") || null);
    const reason = CommandArgs.of().flagString(p, "reason") || "用户手动接管";
    const rec = TakeoverService.of().takeoverShard(root, {shard, reason, by: "user"});
    const scope = rec.shard ? Lang.of().t(`shard ${rec.shard}`, `分片 ${rec.shard}`) : Lang.of().t("the whole task root (all shards)", "整个任务根（所有分片）");
    OutputUtils.write(
      Lang.of().t(`Taken over: ${scope} (reason: ${rec.reason}).\n` +
        `From the next round the supervisor neither re-dispatches nor auto-reviews it; restore with capitalist release.\n` +
        `Takeover only changes supervisor behavior; use capitalist stop-worker <id> to stop the process.\n`,
        `已接管 ${scope}（原因：${rec.reason}）。\n` +
        `自下一轮调度起，监工不再自动重派或验收该分片，执行 capitalist release 后恢复。\n` +
        `接管只改变监工行为，不终止运行中的进程；中断进程使用 capitalist stop-worker <id>。\n`),
    );
    return 0;
  }

  // 交还被接管的分片，恢复自动重派与自动验收。省略分片 = 交还全部。
  cmdRelease(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const shard = p.positional[0] ?? (CommandArgs.of().flagString(p, "shard") || null);
    const {released} = TakeoverService.of().releaseShard(root, shard);
    if (released.length === 0) {
      OutputUtils.write(Lang.of().t(shard ? `Shard ${shard} is not under takeover; nothing to release.\n` : "No shard is under takeover; nothing to release.\n", shard ? `分片 ${shard} 没有被接管，无需交还。\n` : "当前没有处于接管状态的分片，无需交还。\n"));
      return 0;
    }
    OutputUtils.write(
      Lang.of().t(`Released: ${released.map((s) => (s === "*" ? Lang.of().t("the whole task root", "整个任务根") : Lang.of().t(`shard ${s}`, `分片 ${s}`))).join(", ")}.\n` +
        `From the next round the supervisor resumes auto-redispatch and auto-review for those shards.\n`,
        `已交还 ${released.map((s) => (s === "*" ? "整个任务根" : `分片 ${s}`)).join("、")}。\n` +
        `自下一轮调度起，监工恢复对应分片的自动重派与自动验收。\n`),
    );
    return 0;
  }
}
