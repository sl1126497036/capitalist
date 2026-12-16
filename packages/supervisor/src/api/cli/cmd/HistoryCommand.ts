/** `capitalist history`：会话历史折叠层的只读入口与手动重建。三个入口共用同一 envelope，`--json` 与看板同构。
 *  工作进程只读：`--rebuild` / `--rebuild-all` 仅监工可用。 */

import {CommandArgs, type Parsed} from "../CommandArgs";
import {CommandContext} from "./CommandContext";
import {OutputUtils} from "../../../kernel/util/OutputUtils";
import {FoldService} from "../../../service/context/FoldService";
import {LIMITS as HISTORY_LIMITS, HistoryQueryService} from "../../../service/context/HistoryQueryService";
import {type FoldIndexRow, type FoldItem, type FoldRecord} from "../../../model/record/FoldModel";
import {ClockUtils} from "../../../kernel/util/ClockUtils";
import {TextUtils} from "../../../kernel/util/TextUtils";


const EXIT_ARG = 1;

const EXIT_REBUILD = 2;


const SECTION_TITLE: Record<FoldItem["type"], string> = {
  decision: "决策结论",
  requirement: "需求",
  blocker: "卡点",
  artifact: "产出物",
  failure: "失败",
  open: "未完成",
};

export class HistoryCommand {
  private static instance: HistoryCommand | null = null;

  static of(): HistoryCommand {
    return (HistoryCommand.instance ??= new HistoryCommand());
  }

  private fmtAt(at: string): string {
    const s = String(at ?? "");
    // 分钟精度：先转本机时区再截断，直接截 ISO 会得到 UTC 钟点。
    const text = ClockUtils.dateTimeOf(s);
    return text ? text.slice(0, 16) : s;
  }

  private listLine(row: FoldIndexRow): string {
    const tomb = row.evicted ? "  [已淘汰]" : "";
    return `${String(row.lane).padEnd(28)} gen=${String(row.gen).padEnd(3)} ${HistoryCommand.of().fmtAt(String(row.at ?? ""))}  ${String(
      row.cause ?? "",
    ).padEnd(14)} ${String(row.items ?? 0).padStart(2)} 条  ${TextUtils.oneLine(row.head ?? "", 120)}${tomb}`;
  }

  private detailLines(rec: FoldRecord): string[] {
    const lines = [
      `${rec.lane} 第 ${rec.gen} 代（${rec.cause}，${ClockUtils.dateTimeOf(rec.at)}）`,
      `条目 ${rec.items.length} 条，${rec.metrics.chars} 字${rec.truncated ? "，已截断" : ""}`,
      "",
    ];
    for (const type of Object.keys(SECTION_TITLE) as FoldItem["type"][]) {
      const list = rec.items.filter((i) => i.type === type);
      if (list.length === 0) continue;
      lines.push(`## ${SECTION_TITLE[type]}`);
      for (const i of list) lines.push(`- ${i.text}`);
      lines.push("");
    }
    lines.push(
      `原文：.capitalist/ledger/events.jsonl（${HistoryCommand.of().fmtAt(rec.window.from)} 至 ${HistoryCommand.of().fmtAt(rec.window.to)}）`,
    );
    return lines;
  }

  // 入口：`history [<lane>] [--gen n]` / `history search "<关键词>"` / `--rebuild`。
  cmdHistory(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const json = CommandArgs.of().flagBool(p, "json");
    const limit = CommandArgs.of().flagInt(p, "limit", {
      min: 1,
      max: HISTORY_LIMITS.maxLimit,
      fallback: HISTORY_LIMITS.defaultLimit
    });
    const since = CommandArgs.of().flagString(p, "since") ?? "";
    const archived = CommandArgs.of().flagBool(p, "include-archived");
    const worker = Boolean(String(process.env.CAPITALIST_WORKER_ID ?? "").trim());

    // 手动重建：写操作，工作进程不得执行。
    if (CommandArgs.of().flagBool(p, "rebuild") || CommandArgs.of().flagBool(p, "rebuild-all")) {
      if (worker) {
        OutputUtils.write("history --rebuild 只能由监工或人工执行；工作进程只读。\n");
        return EXIT_ARG;
      }
      if (CommandArgs.of().flagBool(p, "rebuild-all")) {
        const r = new FoldService(root).rebuildAll();
        if (json) OutputUtils.writeJson({ok: r.failed === 0, rebuilt: r.rebuilt, failed: r.failed});
        else OutputUtils.write(`全量重建完成：成功 ${r.rebuilt} 代，失败 ${r.failed} 代。\n`);
        return r.failed === 0 ? 0 : EXIT_REBUILD;
      }
      const lane = p.positional[0] ?? CommandArgs.of().flagString(p, "lane") ?? "";
      const gen = CommandArgs.of().flagString(p, "gen") ?? p.positional[1] ?? "";
      if (!lane || !/^\d+$/.test(gen)) {
        OutputUtils.write(
          '用法：capitalist history --rebuild <lane> --gen <n>\n' +
          '  例：capitalist history --rebuild capitalist-19 --gen 2\n',
        );
        return EXIT_ARG;
      }
      const err = new FoldService(root).rebuildFold(lane, Number(gen));
      if (err) {
        if (json) OutputUtils.writeJson({ok: false, error: err});
        else OutputUtils.write(`重建失败：${err}\n`);
        return EXIT_REBUILD;
      }
      if (json) OutputUtils.writeJson({ok: true, lane, gen: Number(gen)});
      else OutputUtils.write(`已重建 ${lane} 第 ${gen} 代摘要。\n`);
      return 0;
    }

    const sub = p.positional[0] ?? "";
    const laneFlag = CommandArgs.of().flagString(p, "lane") ?? "";

    // 检索：大小写不敏感的子串，命中段名标在行尾。
    if (sub === "search") {
      const keyword = p.positional.slice(1).join(" ").trim();
      if (!keyword) {
        OutputUtils.write('用法：capitalist history search "<关键词>" [--lane <lane>] [--since 7d] [--json]\n');
        return EXIT_ARG;
      }
      const hits = HistoryQueryService.of().searchHistory(root, keyword, {
        lane: laneFlag,
        since,
        limit,
        includeArchived: archived
      });
      if (json) {
        OutputUtils.writeJson({ok: true, rows: hits, total: hits.length});
        return 0;
      }
      if (hits.length === 0) {
        OutputUtils.write(HistoryCommand.of().emptyText());
        return 0;
      }
      for (const h of hits) {
        OutputUtils.write(`${HistoryCommand.of().listLine(h)}${h.hit ? `  [${h.hit}]` : ""}\n`);
      }
      return 0;
    }

    const lane = sub && !sub.startsWith("--") ? sub : laneFlag;
    const genText = CommandArgs.of().flagString(p, "gen") ?? "";

    // 详情：分六段输出摘要，末尾固定一行溯源。
    if (lane && /^\d+$/.test(genText)) {
      const rec = HistoryQueryService.of().readHistoryFold(root, lane, genText);
      if (!rec) {
        if (json) OutputUtils.writeJson({ok: false, error: `没有 ${lane} 第 ${genText} 代的摘要`});
        else OutputUtils.write(HistoryCommand.of().emptyText());
        return 0;
      }
      if (json) {
        OutputUtils.writeJson(HistoryQueryService.of().foldEnvelope(rec));
        return 0;
      }
      OutputUtils.write(`${HistoryCommand.of().detailLines(rec).join("\n")}\n`);
      return 0;
    }

    const rows = HistoryQueryService.of().listHistory(root, {lane, since, limit, includeArchived: archived});

    if (json) {
      OutputUtils.writeJson({ok: true, rows, total: rows.length, next: rows.length >= limit ? limit : null});
      return 0;
    }
    if (rows.length === 0) {
      OutputUtils.write(HistoryCommand.of().emptyText());
      return 0;
    }
    for (const row of rows) OutputUtils.write(`${HistoryCommand.of().listLine(row)}\n`);
    if (rows.length >= limit) OutputUtils.write(`（只显示前 ${limit} 条，可用 --limit 调整）\n`);
    return 0;
  }

  private emptyText(): string {
    return "当前会话没有历史摘要。原文仍在 .capitalist/ledger/events.jsonl，可通过 capitalist feed 或看板会话消息查看。\n";
  }
}
