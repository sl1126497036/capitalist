// 文件锁命令行：查询锁状态、释放指定锁与回收过期锁。

import {FileLockModel} from "../../../model/record/FileLockModel";
import type {Parsed} from "../CommandArgs";
import {ClockUtils} from "../../../kernel/util/ClockUtils";
import {CommandContext} from "./CommandContext";


const USAGE =
  '用法：capitalist lock status [<路径>] | capitalist lock release <路径> [--force] | capitalist lock reap';

export class LockCommand {
  private static instance: LockCommand | null = null;

  static of(): LockCommand {
    return (LockCommand.instance ??= new LockCommand());
  }

  private say(s: string): void {
    process.stdout.write(`${s}\n`);
  }

  private fail(s: string): number {
    process.stderr.write(`${s}\n`);
    return 1;
  }

  cmdLock(p: Parsed): number {
    const sub = String(p.positional[0] ?? "status").trim();
    const root = CommandContext.of().rootOrDie(p);

    if (sub === "status" || sub === "ls") {
      const only = p.positional[1] ? String(p.positional[1]) : undefined;
      const {locks, queue} = FileLockModel.of().lockStatus(root, only);
      if (locks.length === 0) {
        LockCommand.of().say(only ? `${only} 上没有锁。` : "没有文件被锁。");
      } else {
        LockCommand.of().say(`文件锁 ${locks.length} 把：`);
        for (const e of locks) {
          const mode = e.mode === "write" ? "写锁" : "读锁";
          const beat = Date.parse(e.beat);
          const age = Number.isFinite(beat) ? Math.max(0, Math.round((Date.now() - beat) / 1000)) : -1;
          LockCommand.of().say(`  [${mode}] ${e.path}`);
          LockCommand.of().say(
            `      持有者 ${e.holder}（pid ${e.pid}，心跳 ${age}s 前，深度 ${e.depth}` +
            `${e.transient ? "，随工具调用释放" : ""}，自 ${e.since}）`,
          );
        }
      }
      if (queue.length > 0) {
        LockCommand.of().say("");
        LockCommand.of().say(`排队 ${queue.length} 个（先到先得，写优先）：`);
        for (const w of queue) {
          LockCommand.of().say(`  [${w.mode === "write" ? "写" : "读"}] ${w.path} ← ${w.holder}（自 ${ClockUtils.dateTimeOf(w.at)}）`);
        }
      }
      return 0;
    }

    if (sub === "release") {
      const target = p.positional[1];
      if (!target) return LockCommand.of().fail(USAGE);
      const force = p.flags.force === true || p.flags.force === "true";
      const {locks} = FileLockModel.of().lockStatus(root, target);
      if (locks.length === 0) {
        LockCommand.of().say(`${target} 上没有锁，无需释放。`);
        return 0;
      }
      let n = 0;
      for (const e of locks) {
        if (force) {
          if (FileLockModel.of().forceRelease(root, e.path)) n += 1;
        } else if (FileLockModel.of().release(root, e.path, e.holder)) {
          n += 1;
        }
      }
      LockCommand.of().say(n > 0 ? `已释放 ${n} 把锁。` : "未释放任何锁：持有者不匹配。如需强制释放，请加 --force。");
      return 0;
    }

    if (sub === "reap") {
      const {reclaimed} = FileLockModel.of().reap(root);
      if (reclaimed.length === 0) {
        LockCommand.of().say("没有可回收的锁（持有者进程均仍在运行，或心跳未过期）。");
        return 0;
      }
      for (const r of reclaimed) LockCommand.of().say(`回收 ${r.path}（${r.holder}：${r.why}）`);
      return 0;
    }

    return LockCommand.of().fail(`未知子命令：${sub}\n${USAGE}`);
  }
}
