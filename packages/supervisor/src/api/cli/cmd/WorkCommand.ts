/**
 * 工作进程命令：向任务根写入一条记录、登记待裁决问题、查看收件箱与任务清单。
 * 所列命令在 `PermissionRules` 的白名单里，工作进程可以执行。
 */

import {TaskMergeRules} from "../../../model/rules/TaskMergeRules";
import {join} from "node:path";
import {IdFormatUtils} from "../../../kernel/util/IdFormatUtils";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {Lang} from "../../../kernel/Lang";
import {INBOX_LEDGER, INBOX_STATUS, InboxModel, type InboxRecord} from "../../../model/dispatch/InboxModel";
import {MsgIdModel, SUPERVISOR_NO} from "../../../model/message/MsgIdModel";
import {JsonFileUtils} from "../../../kernel/util/JsonFileUtils";
import {PathsModel} from "../../../model/record/PathsModel";
import {inbox as inboxLoc} from "../../../model/record/PathLayoutModel";
import {TASK_STATE, type TaskRecordState, TasksModel} from "../../../model/record/TasksModel";
import {IdMapModel} from "../../../model/record/IdMapModel";
import {WorkersModel} from "../../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {AskWaitRules, type AskWaitSnapshot} from "../../../domain/ask/AskWaitRules";
import {SleepUtils} from "../../../kernel/util/SleepUtils";
import {DirectivesService} from "../../../service/loop/DirectivesService";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {AgentRegistry} from "../../../adapter/agent/AgentRegistry";
import {CommandArgs, type Parsed} from "../CommandArgs";
import {CommandContext} from "./CommandContext";
import {OutputUtils} from "../../../kernel/util/OutputUtils";

export class WorkCommand {
  private static instance: WorkCommand | null = null;

  static of(): WorkCommand {
    return (WorkCommand.instance ??= new WorkCommand());
  }

  /**
   * 将业务数据写入 `.capitalist/<名>.jsonl`。
   *
   * 写入点是守卫里 `done` 检查读取的同一批文件，因此路径必须落在 `.capitalist/` 内：允许 `../`
   * 逃逸等同于允许向任意位置写入，与红线层冲突。
   */
  cmdRecord(p: Parsed): number {
    const [file, json] = p.positional;
    if (!file || json === undefined) OutputUtils.die(Lang.of().t('Usage: capitalist record <name> \'{"field":"value"}\'', '用法：capitalist record <名> \'{"字段":"值"}\''));
    const root = CommandContext.of().rootOrDie(p);

    let obj: unknown;
    try {
      obj = JSON.parse(json);
    } catch (err) {
      OutputUtils.die(Lang.of().t(`JSON parse failed: ${TextUtils.errText(err)}`, `JSON 解析失败：${TextUtils.errText(err)}`));
    }

    const name = file.endsWith(".jsonl") ? file : `${file}.jsonl`;
    const target = join(PathsModel.of().supervisorDir(root), name);
    if (!PathsModel.of().isInside(target, PathsModel.of().supervisorDir(root))) OutputUtils.die(Lang.of().t(`Only paths inside .capitalist/ are allowed: ${name}`, `路径必须位于 .capitalist/ 内：${name}`));

    if (!JsonFileUtils.of().appendJsonl(target, obj)) OutputUtils.die(Lang.of().t(`Write failed: ${target}`, `写入失败：${target}`));
    OutputUtils.write(Lang.of().t(`Recorded to .capitalist/${name}\n`, `已记录到 .capitalist/${name}\n`));
    return 0;
  }

  // 登记待裁决问题。监工能在线答复时，ask 命令直接带回答复；转用户后才让工作进程结束回合，由退出回收挂起。
  // 带 --choice 的问题按单选处理，带 --confirm 的按确认处理；两者均不带时为自由作答。
  cmdAsk(p: Parsed): number {
    const text = (CommandArgs.of().positionalText(p) || CommandArgs.of().flagString(p, "text") || "").trim();
    if (!text) OutputUtils.die(Lang.of().t('Usage: capitalist ask "<question>"', '用法：capitalist ask "<问题>"'));
    const root = CommandContext.of().rootOrDie(p);
    CommandContext.of().loadOrDie(root);

    let shard = (CommandArgs.of().flagString(p, "shard") ?? "").trim();
    if (!shard) {
      const wid = process.env.CAPITALIST_WORKER_ID ?? "";
      if (wid) shard = String(WorkersModel.of().loadWorker(root, wid)?.shard ?? "");
    }

    const options = (CommandArgs.of().flagString(p, "choice") ?? "").split("|").map((x) => x.trim()).filter(Boolean);
    if (options.length === 1) {
      OutputUtils.die(Lang.of().t('--choice needs at least two options separated by "|"', '--choice 至少需要两个选项，用 | 分隔'));
    }
    const kind = options.length > 0 ? "choice" : CommandArgs.of().flagBool(p, "confirm") ? "confirm" : "";
    const dispatch = (CommandArgs.of().flagString(p, "dispatch") ?? process.env.CAPITALIST_DISPATCH_ID ?? "").trim();
    const worker = (process.env.CAPITALIST_WORKER_ID ?? "").trim();

    // 编号规则与消息一致：任务号取自派单；未关联派单的问题记 `S0`。
    const taskNo = TasksModel.of().taskNoOfDispatchId(dispatch);
    const id = CommandArgs.of().flagString(p, "id") || MsgIdModel.of().askId(taskNo > 0 ? taskNo : SUPERVISOR_NO);

    const at = new Date().toISOString();
    JsonFileUtils.of().appendJsonl(inboxLoc.qa(root), {
      at,
      at_ts: Date.now() / 1000,
      type: "ask",
      id,
      status: INBOX_STATUS.open,
      text,
      context: CommandArgs.of().flagString(p, "context") ?? "",
      ...(shard ? {shard} : {}),
      ...(kind ? {kind} : {}),
      ...(options.length > 0 ? {options, allow_note: true} : {}),
      ...(dispatch ? {dispatch} : {}),
      ...(worker ? {worker} : {}),
      by: "worker",
      // 工作进程的提问先交监工：监工可答复则直接答复，无法判断时再转用户。
      ...(worker ? {to: "supervisor"} : {}),
      session: process.env.CAPITALIST_SESSION_ID ?? "",
    });

    if (worker) {
      const workerRecord = WorkersModel.of().loadWorker(root, worker);
      if (workerRecord) {
        WorkersModel.of().saveWorker(root, {
          ...workerRecord,
          last_ask_id: id,
        });
      }

      const decision = WorkCommand.of().waitForAskDecision(root, id);
      if (decision.state === "answered" && decision.outcome === "instruct") {
        const dispatchRow = dispatch
          ? DispatchReadsModel.of().readDispatches(root).find((d) => String(d.id) === dispatch)
          : undefined;
        const lineage = String((dispatchRow as {lineage?: string} | undefined)?.lineage ?? dispatch);
        const directives = dispatch
          ? DirectivesService.of().claimDirectives(root, {
              shard,
              dispatchId: dispatch,
              lineage,
              workerId: worker,
              lane: DirectiveRefRules.of().laneKeyOf({shard, lineage}),
              via: "ask_wait",
            })
          : [];
        const directiveBlock = DirectivesModel.of().spliceDirectives("", directives);
        OutputUtils.write(
          directiveBlock ||
            Lang.of().t(
              `Supervisor answer to ${id}:\n${decision.answerText}\nContinue with this answer. Do not end the turn or call report unless the work is finished and passes the report gates.\n`,
              `问${id} 的监工答复：\n${decision.answerText}\n按答复继续执行；只有工作完成并通过收工闸后，才能结束回合或调用 report。\n`,
            ),
        );
        if (directiveBlock) {
          OutputUtils.write(
            Lang.of().t(
              `Continue with the answer above. Do not end the turn or call report unless the work is finished and passes the report gates.\n`,
              `按上述答复继续执行；只有工作完成并通过收工闸后，才能结束回合或调用 report。\n`,
            ),
          );
        }
        return 0;
      }
      if (decision.state === "closed") {
        OutputUtils.write(
          Lang.of().t(
            `Question ${id} was closed. Continue only if the current work can proceed; register a new ask with capitalist ask if blocked again.\n`,
            `问${id} 已关闭。仅在当前工作可以继续时继续执行；若再次受阻，重新执行 capitalist ask 登记。\n`,
          ),
        );
        return 0;
      }
      if (decision.state === "answered") {
        OutputUtils.write(
          Lang.of().t(
            `Question ${id} reached outcome ${decision.outcome}. End this turn now and do not call report.\n`,
            `问${id} 已按“${decision.outcome}”落地。现在结束当前回合，不要调用 report。\n`,
          ),
        );
        return 0;
      }
    }

    OutputUtils.write(
      Lang.of().t(
        `Question registered as ${id} and escalated for user input.\nEnd this turn now and do not call report. The dispatch keeps its concurrency slot and resumes in the same session after the answer.\n`,
        `问题 ${id} 已转用户答复。现在结束当前回合，不要调用 report；等待期间派单保留并发名额，答复后沿用同一会话继续。\n`,
      ),
    );
    return 0;
  }

  /**
   * 工作进程同步等待监工受理。监工判定通常在一轮内返回；只有转用户后才放行进程退出，
   * 避免用户长时间不在电脑旁时仍占用一个活进程。受理通道异常时兜底转用户，由退出挂起接管。
   */
  private waitForAskDecision(root: string, askId: string): AskWaitSnapshot {
    const timeoutMs = 120_000;
    const intervalMs = 1_000;
    const deadline = Date.now() + timeoutMs;
    let snapshot = AskWaitRules.of().snapshot(
      InboxModel.of().readInbox(root).rows as InboxRecord[],
      askId,
    );

    while (snapshot.state === "waiting_supervisor") {
      if (Date.now() >= deadline) {
        InboxModel.of().escalateAsk(root, askId, "监工受理超时，转用户决定");
        break;
      }
      SleepUtils.of().sleepSync(intervalMs);
      snapshot = AskWaitRules.of().snapshot(
        InboxModel.of().readInbox(root).rows as InboxRecord[],
        askId,
      );
    }

    if (snapshot.state === "waiting_supervisor") {
      snapshot = AskWaitRules.of().snapshot(
        InboxModel.of().readInbox(root).rows as InboxRecord[],
        askId,
      );
    }
    return snapshot;
  }

  // 查看待裁决问题。
  cmdInbox(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const want = p.positional[0];
    const {rows: all, ignored, skipped} = InboxModel.of().readInbox(root);
    const rows = all
      .filter((q) => q.type === "ask" && q.status === INBOX_STATUS.open)
      .filter((q) => (want ? q.id === want : true));

    if (ignored.length > 0) {
      // 自检行放在最前面：先说明“记录中有格式错误的行被跳过”，后续列表才不会被误读为完整清单。
      OutputUtils.write(
        Lang.of().t(
          `Ignored ${ignored.length} malformed record(s) (not reviewed): ` +
          `${ignored
            .slice(0, 5)
            .map((i) => `line ${i.line}: ${i.reason}`)
            .join("; ")}${ignored.length > 5 ? " …" : ""}\n`,
          `已忽略 ${ignored.length} 条格式错误的记录（不参与裁决）：` +
          `${ignored
            .slice(0, 5)
            .map((i) => `第 ${i.line} 行 ${i.reason}`)
            .join("；")}${ignored.length > 5 ? " …" : ""}\n`,
        ),
      );
      if (skipped.length > 0) {
        OutputUtils.write(Lang.of().t(`(Read-only ${INBOX_LEDGER} in the same directory; skipped ${skipped.length} non-ledger file(s): ${skipped.slice(0, 5).join(", ")})\n`, `（同目录的 ${INBOX_LEDGER} 为只读，已跳过 ${skipped.length} 个非记录文件：${skipped.slice(0, 5).join("、")}）\n`));
      }
    }

    if (rows.length === 0) {
      OutputUtils.write(Lang.of().t("No open questions\n", "没有待答复问题\n"));
      return 0;
    }
    for (const q of rows) {
      // 采用“问N”而非 `#N`：`#N` 是任务编号（界面与监工共用一套），两者混用会导致编号混淆。
      const tag = q.to === "supervisor" ? Lang.of().t(" (waiting for the supervisor)", "（等待监工处理）") : "";
      OutputUtils.write(`${Lang.of().t(`${q.id} ${q.text}`, `问${q.id} ${q.text}`)}${tag}\n`);
    }
    return 0;
  }

  // 任务池：汇总与清单；backfill / merge 是一次性维护动作，各自只输出对应结果。
  cmdTasks(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    // 旧写法已改为子命令：不静默忽略，直接给出可复制的命令。
    if (CommandArgs.of().flagBool(p, "backfill") || CommandArgs.of().flagBool(p, "merge")) {
      const sub = CommandArgs.of().flagBool(p, "backfill") ? "backfill" : "merge";
      OutputUtils.die(Lang.of().t(
        `Flags --backfill / --merge are retired; use \`capitalist tasks ${sub}\` instead\n`,
        `--backfill / --merge 已停用，改为子命令：capitalist tasks ${sub}\n`));
    }
    const action = String(p.positional[0] ?? "").trim();
    if (action === "backfill") return WorkCommand.of().cmdTasksBackfill(root);
    if (action === "merge") return WorkCommand.of().cmdTasksMerge(root, CommandArgs.of().flagBool(p, "apply"));

    const s = TasksModel.of().taskSummary(root);
    const rows = TasksModel.of().readTasks(root);
    if (CommandArgs.of().flagBool(p, "json")) {
      OutputUtils.write(`${JSON.stringify({...s, tasks: rows}, null, 2)}\n`);
      return 0;
    }
    OutputUtils.write(`${TasksModel.of().summaryLine(s)}\n`);
    if (rows.length === 0) {
      OutputUtils.write(Lang.of().t("(The task pool is empty: no dispatches yet. One entry registers per dispatch.)\n", "（任务池为空：尚未派单。每个派单建立后自动登记一项。）\n"));
      return 0;
    }
    // 排序将未完成项排在前面：失败 -> 待确认 -> 进行中 -> 待派 -> 已验收 -> 已关闭。
    const order: TaskRecordState[] = [
      TASK_STATE.failed,
      TASK_STATE.submitted,
      TASK_STATE.dispatched,
      TASK_STATE.pending,
      TASK_STATE.accepted,
      TASK_STATE.void,
    ];
    const label: Record<TaskRecordState, string> = {
      failed: Lang.of().t("failed", "失败待重试"),
      submitted: Lang.of().t("submitted (self-reported done, unreviewed)", "待确认（已报告完成，尚未验收）"),
      dispatched: Lang.of().t("in progress", "进行中"),
      pending: Lang.of().t("queued", "待派"),
      accepted: Lang.of().t("accepted", "已验收"),
      void: Lang.of().t("closed", "已关闭"),
    };
    for (const st of order) {
      const list = rows.filter((t) => t.state === st);
      if (list.length === 0) continue;
      OutputUtils.write(Lang.of().t(`\n[${label[st]}] ${list.length} item(s)\n`, `\n[${label[st]}] ${list.length} 项\n`));
      for (const t of list.slice(-40)) {
        const tag = t.tags.length > 0 ? `  #${t.tags.join(",")}` : "";
        OutputUtils.write(`  ${IdFormatUtils.of().taskNoLabel(Number(t.no))}  ${t.title}${tag}\n`);
      }
      if (list.length > 40) OutputUtils.write(Lang.of().t(`  …and ${list.length - 40} more\n`, `  …另有 ${list.length - 40} 项\n`));
    }
    return 0;
  }

  // 回填：将已经存在的派单记录投影成任务项，可重复执行。
  private cmdTasksBackfill(root: string): number {
    const ds = DispatchReadsModel.of().readDispatches(root);
    for (const d of ds) {
      TasksModel.of().ensureTaskForDispatch(root, d);
      TasksModel.of().syncTaskForDispatch(root, d);
    }
    OutputUtils.write(Lang.of().t(`Backfilled the task pool from ${ds.length} dispatch record(s)\n`, `已按 ${ds.length} 条历史派单回填任务池\n`));
    return 0;
  }

  // 同义归并：将“同一件事被反复追加”产生的重复项合并为一条；默认只预览。
  private cmdTasksMerge(root: string, apply: boolean): number {
    const groups = TaskMergeRules.of().planMerges(root);
    const total = groups.reduce((n, g) => n + g.drop.length, 0);
    if (groups.length === 0) {
      OutputUtils.write(Lang.of().t("No duplicate entries found\n", "没有发现同义重复项\n"));
      return 0;
    }
    OutputUtils.write(Lang.of().t(`${groups.length} merge group(s) covering ${total} duplicate item(s)\n`, `可归并 ${groups.length} 组，涉及重复项 ${total} 项\n`));
    for (const g of groups.slice(0, 25)) {
      OutputUtils.write(Lang.of().t(`  ${g.keep} <- ${g.drop.length} item(s): ${g.title.slice(0, 56)}\n`, `  ${g.keep} ← ${g.drop.length} 项：${g.title.slice(0, 56)}\n`));
    }
    if (groups.length > 25) OutputUtils.write(Lang.of().t(`  …and ${groups.length - 25} more group(s)\n`, `  …另有 ${groups.length - 25} 组\n`));
    if (!apply) {
      OutputUtils.write(Lang.of().t("\nPreview only. Add --apply to confirm (merged items become void, not deleted; traceable)\n", "\n仅为预览。确认后使用 --apply 执行（归并项转为已关闭，不删除，可追溯）。\n"));
      return 0;
    }
    const n = TasksModel.of().applyMerges(root, groups);
    OutputUtils.write(Lang.of().t(`Merged: ${groups.length} group(s), ${n} item(s) closed (merged_into points to the kept one)\n`, `已归并：${groups.length} 组，${n} 项转为已关闭（merged_into 指向代表项）\n`));
    return 0;
  }
}
