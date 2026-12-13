/** 记录类命令：裁决答复、违规纠正、会话、复核、就绪标记、记录。只读写 `.capitalist/` 下的记录，不做判定。
 *  字段与 Python 引擎保持一致（`inbox/qa.jsonl`、`violations.jsonl`、`review.jsonl`、`sessions.json`、`ledger.jsonl`）——
 *  两边读同一份目录，字段漂移会导致更换实现后无法读取历史数据。 */

import {ReviewLedgerModel} from "../../../model/record/ReviewLedgerModel";

import {ViolationLedgerModel} from "../../../model/record/ViolationLedgerModel";

import {SessionLedgerModel} from "../../../model/record/SessionLedgerModel";

import {existsSync, readFileSync, writeFileSync} from "node:fs";

import {basename, join} from "node:path";

import {ParseUtils} from "../../../kernel/util/ParseUtils";

import {TextUtils} from "../../../kernel/util/TextUtils";

import {PolicyGateRules} from "../../../model/rules/PolicyGateRules";

import {PolicyModel, type Policy} from "../../../model/policy/PolicyModel";

import {JsonFileUtils} from "../../../kernel/util/JsonFileUtils";

import {LedgerModel, type ReviewRecord} from "../../../model/record/LedgerModel";

import {FoldService} from "../../../service/context/FoldService";

import {MQ_NEEDS, MQ_SEVERITY, MqModel} from "../../../model/dispatch/MqModel";

import {BoardClientGateway} from "../../../adapter/board/BoardClientGateway";

import {AnswerService} from "../../../service/loop/AnswerService";

import {PathsModel} from "../../../model/record/PathsModel";

import {
  inbox as inboxLoc,
  config as configLoc,
  ledger as ledgerLoc,
  meta as metaLoc
} from "../../../model/record/PathLayoutModel";

import {ProcessStore} from "../../../domain/worker/ProcessStore";

import {WorkersModel} from "../../../model/record/WorkersModel";

import {WorkerLogService} from "../../../service/worker/WorkerLogService";

import {HostPaths} from "../../../adapter/agent/HostPaths";

import {TaskStateModel} from "../../../model/record/TaskStateModel";

import type {RedlineHit, TaskState} from "../../../kernel/Types";

import {CommandArgs, type Parsed} from "../CommandArgs";
import {CommandContext} from "./CommandContext";


// 记录里证据的四项。少一项就不算“已证实”。
const EVIDENCE_FIELDS = ["baseline", "probe", "diff", "repro"] as const;

export class RecordsCommand {
  private static instance: RecordsCommand | null = null;

  static of(): RecordsCommand {
    return (RecordsCommand.instance ??= new RecordsCommand());
  }

  /**
   * 监工下发指导：关闭问题并写答复记录，答复随后送回原派单。
   *
   * 与看板裁决共用 `service/loop/answer`：命令行、看板两条入口对答复的处理必须一致，
   * 否则同一个问题在不同入口答复后，一个恢复执行、一个不恢复。
   */
  cmdAnswer(p: Parsed): number {
    const [id, ...rest] = p.positional;
    const guidance = rest.join(" ") || CommandArgs.of().flagString(p, "text") || "";
    if (!id || !guidance) throw new Error('用法：capitalist answer <问题id> "<指导>"');

    const {root} = CommandContext.of().ctxOrDie(p);
    const res = AnswerService.of().answerQuestion(root, id, {text: guidance, by: "supervisor"});
    if (!res.ok) throw new Error(`${res.why}。执行 capitalist inbox 查看当前待裁决问题。`);
    if (res.reset) {
      process.stdout.write(`已重置分片 ${res.reset} 的重派计数：已记录的失败不再计入上限。\n`);
    }

    process.stdout.write(`已答复 问${id}：${guidance}\n`);
    process.stdout.write(
      res.resumed
        ? `派单 ${res.resumed} 已恢复执行。\n`
        : "问题没有关联派单，答复已写入下一步，工作进程随后读取。\n",
    );
    return 0;
  }

  /**
   * 监工登记：违规已改正。
   *
   * 不消解时收工闸会持续按第三次违规拦截。
   */
  cmdCorrect(p: Parsed): number {
    const {root} = CommandContext.of().ctxOrDie(p);
    const rule = CommandArgs.of().flagString(p, "rule");
    const note = CommandArgs.of().flagString(p, "note") ?? "";
    // 未显式指定会话时传 undefined，让消解覆盖所有会话的同类违规。
    // 传空串会被视为“只匹配 session 为空的记录”，而 hook 写入的记录 session 均不为空。
    const session = CommandContext.of().sessionId() || undefined;

    const n = ViolationLedgerModel.of().resolveViolations(root, {rule, session, note});
    if (n === 0) {
      process.stdout.write(`没有需要纠正的记录（${rule ? `规则 ${rule}` : "当前会话"}）\n`);
      return 0;
    }
    process.stdout.write(`已标记纠正：违规 ${n} 条${rule ? `（规则 ${rule}）` : "（当前会话全部）"}\n`);

    const left = ViolationLedgerModel.of().openViolations(root, session);
    if (left.length > 0) {
      process.stdout.write(`仍有 ${left.length} 条未消解：\n`);
      for (const v of left) process.stdout.write(`  ${v.rule}（第 ${v.nth} 次）${v.label ?? ""}\n`);
    }
    return 0;
  }

  /**
   * 指定工作进程的动作时间线，入口是 `capitalist workers <进程号>`（旧名 `worker` 保留兼容）。
   *
   * 供监工作为“上下文索引”使用：对话层只看到一行摘要（所属会话 / 剩余上下文 / 已执行的动作），
   * 无法判定事项是否执行过时，用本命令查看明细，不推断，也不新建派单。
   *
   * 输出三部分：身份（所属派单、会话与状态）-> 统计（修改过哪些文件、执行过几次构建与测试）
   * -> 时间线（最近 15 条动作，正序）。全部来自 worker 的日志与记录，不做推断。
   *
   * 仅需任务根：进程记录与任务状态、守卫无关，归档后的任务根也应可查。
   */
  cmdWorker(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const id = String(p.positional[0] ?? "").trim();
    if (!id) throw new Error("用法：capitalist workers <进程号>（进程号见看板任务卡或 capitalist status）");
    const w = WorkersModel.of().loadWorker(root, id);
    if (!w) throw new Error(`未找到进程：${id}。`);

    const lane = String((w as unknown as { ai_session?: string }).ai_session ?? "");
    const label = w.dispatch ? JsonFileUtils.of().readJsonl<{ id: string; title?: string; status?: string }>(
      inboxLoc.dispatch(root),
    ).find((d) => String(d.id) === String(w.dispatch)) : null;
    process.stdout.write(
      `进程 ${w.id} | ${w.status}${w.exit_code !== null && w.exit_code !== undefined ? `（exit ${w.exit_code}）` : ""}\n`,
    );
    process.stdout.write(`派单 ${w.dispatch || "（无）"}${label?.title ? ` | ${label.title}` : ""}\n`);
    process.stdout.write(`所属会话 ${lane || "（未登记）"}\n`);

    const log = String(w.log ?? "");
    if (!log || !existsSync(log)) {
      process.stdout.write("没有日志，无法查看动作\n");
      return 0;
    }
    let parts: ReturnType<typeof WorkerLogService.prototype.parseWorkerLog>;
    try {
      parts = WorkerLogService.of().parseWorkerLog(readFileSync(log, "utf8").split(/\r?\n/), {stream: true});
    } catch (e) {
      process.stdout.write(`日志无法读取：${TextUtils.errText(e)}\n`);
      return 0;
    }

    const edits = new Set<string>();
    const reads = new Set<string>();
    const acts: string[] = [];
    let build = 0;
    let test = 0;
    for (const t of parts.tools) {
      const s = String(t).replace(/^▸\s*/, "").replace(/\s+/g, " ").trim();
      if (!s) continue;
      acts.push(s);
      if (/^修改\s/.test(s)) edits.add(s.replace(/^修改\s*/, ""));
      else if (/^读取\s/.test(s)) reads.add(s.replace(/^读取\s*/, ""));
      else if (/build|构建|tsc|vite|webpack/i.test(s)) build += 1;
      else if (/test|测试|pytest|jest|vitest/i.test(s)) test += 1;
    }
    const buildTest = build > 0 || test > 0 ? `，构建 ${build} 次、测试 ${test} 次` : "";
    process.stdout.write(
      `动作 ${acts.length} 条：修改 ${edits.size} 个文件、读取 ${reads.size} 个${buildTest}\n`,
    );
    if (edits.size) process.stdout.write(`修改过：${[...edits].join("、")}\n`);
    const tail = acts.slice(-15);
    if (tail.length) {
      process.stdout.write("时间线（最近 15 条）：\n");
      for (const a of tail) process.stdout.write(`  ${a}\n`);
    }
    return 0;
  }

  /**
   * 列出当前任务根上登记过的会话。
   *
   * 多进程并行时是“谁运行中”的唯一视图。
   */
  cmdSessions(p: Parsed): number {
    const {root} = CommandContext.of().ctxOrDie(p);
    const all = SessionLedgerModel.of().loadSessions(root);
    const ids = Object.keys(all);
    if (ids.length === 0) {
      process.stdout.write("尚未登记任何会话（hook 运行一次后才会登记）\n");
      return 0;
    }
    for (const id of ids) {
      const s = all[id];
      if (!s) continue;
      const mark = s.retired ? "已退役" : "运行中";
      process.stdout.write(
        `${id.slice(0, 12).padEnd(13)} ${s.role.padEnd(10)} ${mark.padEnd(5)} last=${s.last_seen}${
          s.note ? `  ${s.note}` : ""
        }\n`,
      );
    }
    return 0;
  }

  // 退役一个会话（交接 / 换进程）。
  cmdRetire(p: Parsed): number {
    const {root} = CommandContext.of().ctxOrDie(p);
    const id = p.positional[0] ?? CommandContext.of().sessionId();
    if (!id) throw new Error("用法：capitalist retire <会话id> [--note 交接说明]（或设置 CAPITALIST_SESSION_ID）");
    const ok = new FoldService(root).retireSessionAndFold(id, CommandArgs.of().flagString(p, "note") ?? "");
    if (!ok) throw new Error(`未登记会话：${id}。`);
    process.stdout.write(`已退役 ${id}。新会话接手前请先查看 capitalist status 与 .capitalist/ 下的记录。\n`);
    return 0;
  }

  /**
   * 待复核项。
   *
   * 越界但经授权放行的动作均列出；不复核相当于无约束。
   */
  cmdReview(p: Parsed): number {
    const {root} = CommandContext.of().ctxOrDie(p);
    const [action, match] = p.positional;

    if (action === "resolve") {
      if (!match) throw new Error("用法：capitalist review resolve <序号|证据片段>");
      const n = ReviewLedgerModel.of().resolveReviews(root, match);
      if (n === 0) throw new Error(`没有匹配的待复核项：${match}`);
      process.stdout.write(`已消解 ${n} 条待复核项。\n`);
      return 0;
    }

    const rows = ReviewLedgerModel.of().openReviews(root);
    if (rows.length === 0) {
      process.stdout.write("没有待复核项\n");
      return 0;
    }
    rows.forEach((r: ReviewRecord, i: number) => {
      process.stdout.write(
        `[${i}] ${r.rule ?? ""} ${r.label ?? ""}\n    ${String(r.evidence ?? "").slice(0, 160)}\n` +
        (r.why ? `    原因：${r.why}\n` : ""),
      );
    });
    process.stdout.write(`\n共 ${rows.length} 条。确认合规后：capitalist review resolve <序号>\n`);
    return 0;
  }

  /**
   * 通用就绪标记，写 `.capitalist/scope.json`。
   *
   * 守卫可用 `json_keys` 检查标记值，作为任务的验收证据之一。
   * 形式是 `key=value`（与 Python 一致）。
   */
  cmdScope(p: Parsed): number {
    const pairs = p.positional.filter((x) => x.includes("="));
    if (pairs.length === 0) throw new Error("用法：capitalist scope assets=1 rules=1 grading=1");

    const {root} = CommandContext.of().ctxOrDie(p);
    const file = configLoc.scope(root);
    const cur = RecordsCommand.of().readJsonlSafe(file);

    for (const pair of pairs) {
      const [k, v = ""] = pair.split("=", 2);
      const key = (k ?? "").trim();
      if (!key) continue;
      const val = v.trim();
      cur[key] =
        ["1", "true", "yes", "on"].includes(val)
          ? true
          : ["0", "false", "no", "off"].includes(val)
            ? false
            : val;
    }
    cur["updated_at"] = new Date().toISOString();
    JsonFileUtils.of().writeJson(file, cur);

    process.stdout.write("就绪标记（.capitalist/scope.json）：\n");
    for (const [k, v] of Object.entries(cur)) {
      if (k === "updated_at") continue;
      process.stdout.write(`  ${v ? "[x]" : "[ ]"} ${k} = ${String(v)}\n`);
    }

    return 0;
  }

  private readJsonlSafe(file: string): Record<string, unknown> {
    try {
      if (!existsSync(file)) return {};
      const d = JSON.parse(readFileSync(file, "utf8")) as unknown;
      return d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  /**
   * 仅修改“下一步”文本，不改动任务树与计数。
   */
  cmdSetNext(p: Parsed): number {
    const text = p.positional.join(" ") || CommandArgs.of().flagString(p, "text");
    if (!text) throw new Error('用法：capitalist set-next "<下一步做什么>"');
    const {root} = CommandContext.of().ctxOrDie(p);
    if (TaskStateModel.of().update(root, (s) => {
      s.next_action = text;
    }) === null) {
      throw new Error(CommandContext.of().stateConflictText());
    }
    process.stdout.write(`下一步：${text}\n`);
    return 0;
  }
}
