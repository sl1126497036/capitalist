import {ClockUtils} from "../../../kernel/util/ClockUtils";
import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {DispatchTreeRules} from "../../../model/rules/DispatchTreeRules";
import {DispatchPatchModel} from "../../../model/dispatch/DispatchPatchModel";
import {ACTOR, DISPATCH_STATUS, DispatchStatusModel} from "../../../model/record/DispatchStatusModel";
import {existsSync, rmSync} from "node:fs";
import {TailUtils} from "../../../kernel/util/TailUtils";
import {JsonFileUtils} from "../../../kernel/util/JsonFileUtils";
import {inbox as inboxLoc, runtime as runtimeLoc} from "../../../model/record/PathLayoutModel";
import {SupervisorRowRules} from "../../../model/rules/SupervisorRowRules";
import {DirectivesModel, DIRECTIVE_OUTCOMES, type DirectiveOutcome} from "../../../model/dispatch/DirectivesModel";
import {DirectivesService} from "../../../service/loop/DirectivesService";
import {AskHoldService} from "../../../service/loop/AskHoldService";
import {TakeoverService} from "../../../service/loop/TakeoverService";
import {WorkerControlService} from "../../../service/worker/WorkerControlService";
import {ThreadNoService} from "../../../service/usage/ThreadNoService";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {MQ_NEEDS, MQ_SEVERITY, MqMessage, MqModel} from "../../../model/dispatch/MqModel";
import {BoardClientGateway} from "../../../adapter/board/BoardClientGateway";
import {LIMITS as GUARD_LIMITS} from "../../../model/guard/Limits";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {InboxModel} from "../../../model/dispatch/InboxModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {WorkersModel, WORKER_STATUS, WorkerRecord} from "../../../model/record/WorkersModel";
import {ProcessStore} from "../../../domain/worker/ProcessStore";
import {WorkerRegistryService} from "../../../service/worker/WorkerRegistryService";
import {DispatchWriteModel} from "../../../model/dispatch/DispatchWriteModel";
import {GroundingPromptService} from "../../../service/worker/prompts/GroundingPromptService";
import {FileLockModel} from "../../../model/record/FileLockModel";
import {RestartIntentRules} from "../../../model/rules/RestartIntentRules";
import {Lang} from "../../../kernel/Lang";
import {CommandArgs, type Parsed} from "../CommandArgs";
import {CommandContext} from "./CommandContext";
import {RecordsCommand} from "./RecordsCommand";
import {OutputUtils} from "../../../kernel/util/OutputUtils";

export class ProcCommand {
  private static instance: ProcCommand | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): ProcCommand {
    return (ProcCommand.instance ??= new ProcCommand());
  }

  private static readonly state = {
    // 最近一次就地打回的原因；没有就地打回时为空。
    lastRejectWhy: "",
  };


  /**
   * 后台启动监工。
   *
   * 已移除。监工在终端前台常驻，由用户执行命令启动；宿主会话在沙箱里，会话内不提供启动入口。
   */

  // 读取工作进程日志末尾的退出原因。

  private workerExitReason(root: string, w: WorkerRecord): string {
    try {
      const file = WorkersModel.of().workerLogPath(root, w.id);
      const tail = TailUtils.of().tailBytes(file, 8_192);
      const err = tail.match(/"errors"\s*:\s*\[\s*"((?:[^"\\]|\\.){0,400})"/);
      if (err && err[1]) {
        const text = String(JSON.parse(`"${err[1]}"`)).replace(/\s+/g, " ").trim();
        if (text) return text.slice(0, 160);
      }
      const code = tail.match(/"errors_info"\s*:\s*\[\s*\{[^}]*"status"\s*:\s*(\d{3})/);
      if (code && code[1]) return Lang.of().t(`upstream HTTP ${code[1]}`, `上游返回 HTTP ${code[1]}`);
      return "";
    } catch {
      return "";
    }
  }

  // 请求监工停止。

  cmdSuperviseStop(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const rec = SupervisorRecordModel.of().loadSupervisor(root);
    if (!rec) OutputUtils.die(Lang.of().t("No supervisor record in this task root. Run capitalist supervise first.", "任务根没有监工记录。请先执行 capitalist supervise。"));
    const force = CommandArgs.of().flagBool(p, "force");
    if (!SupervisorRecordModel.of().requestSupervisorStop(root, force ? "forced stop by user" : "stopped by user", force)) {
      OutputUtils.die(Lang.of().t("Failed to write the stop request", "停止请求写入失败"));
    }
    OutputUtils.write(
      force
        ? Lang.of().t(`Stop requested (pid ${rec.pid}). Running workers will be stopped.\n`, `已请求强制停止监工（pid ${rec.pid}）：进行中工作进程一并结束。\n`)
        : Lang.of().t(`Stop requested (pid ${rec.pid}). No new dispatches; exits after running ones finish.\n`, `已请求停止监工（pid ${rec.pid}）：停止派发新派单，进行中派单结束后退出。\n`),
    );
    return 0;
  }

  // 从派单记录读取分片与派生链，用于判断哪些插话属于本分片。

  private loadDispatchScope(root: string, id: string): { shard: string; lineage: string } {
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === id);
    return {
      shard: String(d?.shard ?? ""),
      lineage: String((d as { lineage?: string } | undefined)?.lineage ?? id),
    };
  }

  // “重启监工”派单的证据闸。

  private restartEvidenceGap(root: string, id: string): string {
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === id);
    if (!RestartIntentRules.of().isRestartSupervisorDispatch(String(d?.action ?? ""))) return "";
    const capitalist = SupervisorRecordModel.of().loadSupervisor(root);
    const startedAt = Date.parse(String(capitalist?.started_at ?? ""));
    const dispatchedAt = Date.parse(String(d?.at ?? ""));
    if (!SupervisorRecordModel.of().isSupervisorAlive(root)) {
      return Lang.of().t("Supervisor is not running: no restart happened, or it did not start again", "监工未运行：可能未执行重启，或重启后未成功启动。");
    }
    if (!Number.isFinite(startedAt) || !Number.isFinite(dispatchedAt) || startedAt <= dispatchedAt) {
      return Lang.of().t(
        `Same supervisor instance (pid ${capitalist?.pid ?? "?"}, started ${ClockUtils.dateTimeOf(capitalist?.started_at) || "unknown"}); no restart since this dispatch`,
        `仍是同一监工实例（pid ${capitalist?.pid ?? "?"}，启动于 ${ClockUtils.dateTimeOf(capitalist?.started_at) || "未知"}），本派单创建后未重启`,
      );
    }
    return "";
  }

  // 解析 `--outcome` 参数。

  private parseOutcomeArgs(raw: string): { ref: string; outcome: DirectiveOutcome; note: string }[] {
    const out: { ref: string; outcome: DirectiveOutcome; note: string }[] = [];
    for (const seg of String(raw ?? "").split(/[;；\n]+/)) {
      const s = seg.trim();
      if (!s) continue;
      const eq = s.indexOf("=");
      if (eq <= 0) continue;
      const ref = s.slice(0, eq).trim();
      const rest = s.slice(eq + 1).trim();
      const m = /^([a-z_]+)\s*(?:[:：]\s*([\s\S]*))?$/i.exec(rest);
      if (!m) continue;
      const outcome = String(m[1]).toLowerCase() as DirectiveOutcome;
      if (!DIRECTIVE_OUTCOMES.includes(outcome)) continue;
      out.push({ref, outcome, note: String(m[2] ?? "").trim()});
    }
    return out;
  }

  // 等待监工对报告的裁决。
  private async awaitVerdict(
    root: string,
    id: string,
    maxMs: number,
  ): Promise<"accepted" | "rejected" | "escalated" | "error" | "timeout" | "suspended"> {
    const t0 = Date.now();
    const rejectFile = inboxLoc.reject(root, id);
    for (; ;) {
      // 超时分成两种：等待人工挂起退出，以及等待监工轮到后继续执行。
      if (Date.now() - t0 >= maxMs) return this.waitsForUser(root, id) ? "suspended" : "timeout";
      // 3 秒一次：监工调度周期为 5 秒，更密的轮询无收益。
      await new Promise((r) => setTimeout(r, 3000));
      /*
       * 就地打回：监工发现原进程仍在运行，将原因写成一次性答复，不结束、不重派。
       * 答复读取后即删除，同一份打回只应生效一次，否则 worker 每次上报均会被旧结论挡回。
       */
      const reject = JsonFileUtils.of().readJson<{ why?: string } | null>(rejectFile, null);
      if (reject) {
        try {
          rmSync(rejectFile, {force: true});
        } catch {
          // 删除失败不影响判断：下一轮还会读到，最多多重试一次
        }
        ProcCommand.state.lastRejectWhy = String(reject.why ?? "");
        return "rejected";
      }
      const cur = DispatchReadsModel.of().readDispatches(root).find((d) => String(d.id) === id);
      const st = String(cur?.status ?? "");
      if (st === DISPATCH_STATUS.done || st === DISPATCH_STATUS.canceled) return "accepted";
      // 暂停中的派单按升级处理：不按打回处理，工作进程不再改动。
      if (st === DISPATCH_STATUS.open && String((cur as {
        paused_by?: string
      } | undefined)?.paused_by ?? "") === "supervisor") {
        return "escalated";
      }
      if (st === DISPATCH_STATUS.open) return "rejected";
      if (st === DISPATCH_STATUS.failed) {
        const why = String((cur as { note?: string } | undefined)?.note ?? "");
        return why.startsWith("报告未通过审查") ? "rejected" : "error";
      }
    }
  }

  // 派单是否仍有问题等待用户答复或答复结论落地：此时不能按完成/失败上报收尾。
  private waitsForUser(root: string, id: string): boolean {
    return Boolean(AskHoldService.of().decisionForDispatch(root, id));
  }

  // 报告前的提问闸：问题未落地时，工作进程应结束回合，由退出回收把派单挂到答复上。
  private reportAskGate(root: string, id: string): number | null {
    const ask = AskHoldService.of().decisionForDispatch(root, id);
    if (!ask) return null;
    OutputUtils.write(
      Lang.of().t(
        `Cannot report yet: question ${ask.id} is still waiting for an answer. End this turn now and do not call report. The dispatch keeps its slot and resumes in the same session after the answer arrives.\n`,
        `暂不能上报结束：问题 ${ask.id} 仍在等待答复。现在结束当前回合，不要调用 report；派单继续占用并发名额，答复到达后沿用同一会话继续执行。\n`,
      ),
    );
    return 1;
  }

  // 打回的原因：就地打回时用刚读到的答复，否则读取派单 note；两者均无时如实说明未提供原因。

  private verdictReason(root: string, id: string): string {
    if (ProcCommand.state.lastRejectWhy) return ProcCommand.state.lastRejectWhy;
    const d = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === id);
    const note = String((d as { note?: string } | undefined)?.note ?? "").trim();
    return note || Lang.of().t("(supervisor left no reason)", "（监工未写原因）");
  }

  // 用法：缺派单 id 时只输出用法一行。

  private reportUsage(): number {
    OutputUtils.die(
      Lang.of().t(
        'Usage: capitalist report <dispatch-id> --status done|failed --note "<what was done>" [--evidence "<deliverable and check results>"]' +
        ' [--added "<new user requirements>"] [--outcome "<ref>=done|not_mine|blocked;…"]',
        '用法：capitalist report <派单id> --status done|failed --note "<完成内容>" [--evidence "<产出物路径、验证方式与结果>"]' +
        ' [--added "<用户新增的需求>"] [--outcome "<编号>=done|not_mine|blocked;…"]',
      ),
    );
    return 1;
  }

  // 登记 `--outcome` 的各条插话结论。格式不对时返回退出码 1。

  private recordOutcomes(root: string, id: string, outcomeRaw: string): number | null {
    const outcomes = this.parseOutcomeArgs(outcomeRaw);
    if (outcomeRaw && outcomes.length === 0) {
      OutputUtils.die(
        Lang.of().t(
          `Invalid --outcome value. Write it as --outcome "<ref>=done"; separate multiple entries with semicolons.\n` +
          `The outcome must be one of ${DIRECTIVE_OUTCOMES.join(" / ")} (a colon and a short note are allowed).`,
          '--outcome 格式不对。请写作 --outcome "<编号>=done"，多条用分号隔开；' +
          `结论只能是 ${DIRECTIVE_OUTCOMES.join(" / ")}（可在结论后用冒号补充说明）。`,
        ),
      );
      return 1;
    }
    const okOutcomes: string[] = [];
    const badOutcomes: string[] = [];
    for (const o of outcomes) {
      const r = DirectivesService.of().markDirectiveOutcome(root, o.ref, o.outcome, {note: o.note, by: id});
      if (r.ok) okOutcomes.push(`${o.ref}=${o.outcome}`);
      else badOutcomes.push(`${o.ref}：${r.reason}`);
    }
    if (okOutcomes.length) OutputUtils.write(Lang.of().t(`${okOutcomes.length} directive outcome(s) recorded: ${okOutcomes.join(", ")}\n`, `已登记 ${okOutcomes.length} 条插话结论：${okOutcomes.join("，")}\n`));
    for (const bad of badOutcomes) OutputUtils.write(Lang.of().t(`1 outcome not recorded: ${bad}\n`, `有 1 条结论未写入：${bad}\n`));
    return null;
  }

  // “重启监工”类派单的证据闸：未实际重启不得结束。格式已固定，逐行打印。

  private reportRestartGap(root: string, id: string, gap: string): number {
    OutputUtils.write(Lang.of().t(`Not accepted: ${gap}\n`, `暂不能结束：${gap}\n`));
    OutputUtils.write(Lang.of().t("This dispatch can only be closed after a real supervisor restart (new pid and start time).\n", "重启类派单只有在监工实际重启后才能结束（新 pid 与新启动时间）。\n"));
    OutputUtils.write(Lang.of().t("Workers must not restart the supervisor; it schedules them. Options:\n", "工作进程不得重启监工：监工负责调度工作进程。处理方式：\n"));
    OutputUtils.write(Lang.of().t("  1) Start it externally (scripts\\restart-supervisor.bat or a scheduled task);\n", "  1) 由外部启动（scripts\\restart-supervisor.bat 或计划任务）；\n"));
    OutputUtils.write(Lang.of().t("  2) Or run capitalist reload to persist progress, then restart it externally;\n", "  2) 或先执行 capitalist reload 保存进度，再由外部重新启动；\n"));
    OutputUtils.write(Lang.of().t(`  3) After the restart is confirmed, cancel it with capitalist cancel ${id} --note "<new pid / start time>".\n`, `  3) 确认重启后，执行 capitalist cancel ${id} --note "<新 pid / 新启动时间>" 取消该派单。\n`));
    return 1;
  }

  /**
   * 收工闸：尚未给出结论的插话不得结束。
   *
   * 收工闸拦截的是“未回报”，而非“未执行”；挡回一次后应让工作进程一次性补齐，因此直接给出完整的命令行。
   * 若只列原文不列命令，模型会自行改写格式，再次被拦截，反复几次会形成新的卡点。
   */

  private reportPendingGate(root: string, id: string): number | null {
    const target = this.loadDispatchScope(root, id);
    const me = String(process.env.CAPITALIST_WORKER_ID ?? "");
    const statusOf = new Map(
      DispatchReadsModel.of().readDispatches(root).map((d) => [String(d.id ?? ""), String(d.status ?? "")]),
    );
    const pending = DirectivesModel.of().listDirectives(root).filter((x) => {
      // “尚未落实”而不是“尚未被领取”。
      if (!DirectiveRefRules.of().isDirectiveOpen(x)) return false;
      // 监工通知（权限裁决等）属于执行通知，无需落实结论。
      if (!DirectiveRefRules.of().requiresOutcome(x)) return false;
      /*
       * 已送达的插话仅归属实际接收派单：收工闸沿用该归属规则，避免将上一派单的遗留插话计入同链重试派单，
       * 而写入结论时又因送达方不符被拒绝。未送达的插话仍按送达条件匹配，拦截刚登记且可能被下一派单接收的条目。
       */
      const owner = DirectiveRefRules.of().ownerOf(x);
      if (owner) {
        if (owner !== id) return false;
        const status = statusOf.get(owner);
        if (status && !DispatchStatusModel.of().isOpen(status)) return false;
      } else {
        const mine = DirectiveRefRules.of().directiveMatches(x, {
          shard: target.shard,
          dispatchId: id,
          lineage: target.lineage,
          ...(me ? {workerId: me} : {}),
        });
        if (!mine) return false;
      }
      /*
       * 送达太久尚无结论：不再因超时阻断收工。
       *
       * 新语义多了一条死锁路径（收到要求但不回报 -> 永远无法报完成）。保留超时放行窗口，
       * 使派单能够结案；缺失的结论由验收判定在材料中指出，不由收工闸拦截。
       */
      const dAt = Date.parse(String((x as { delivered_at?: string }).delivered_at ?? ""));
      if (Number.isFinite(dAt) && Date.now() - dAt >= GUARD_LIMITS.directiveOutcomeGuardMs) return false;
      // 只拦截“刚登记、仍可能被下一次派单接收”的。
      const at = Date.parse(String((x as { at?: string }).at ?? ""));
      return !Number.isFinite(at) || Date.now() - at < GUARD_LIMITS.directiveStaleMs;
    });
    if (pending.length === 0) return null;
    OutputUtils.write(Lang.of().t(`Cannot finish yet: ${pending.length} directive(s) lack an outcome\n`, `暂不能结束：还有 ${pending.length} 项要求未给出结论\n`));
    for (const x of pending) {
      OutputUtils.write(`  - [${DirectiveRefRules.of().directiveShortRef(x)}] ${String(x.text ?? "").slice(0, 140)}\n`);
    }
    OutputUtils.write(Lang.of().t("Report one outcome per directive, then run capitalist report --outcome \"<ref>=done\":\n", "逐条回报结论后再执行 capitalist report --outcome \"<编号>=done\"：\n"));
    OutputUtils.write(Lang.of().t("For directives owned elsewhere, use not_mine and state the owner; for ones you cannot complete, use blocked and name the blocker.\n", "不属于本派单的要求填写 not_mine 并注明归属；无法执行的要求填写 blocked 并说明卡点。\n"));
    OutputUtils.write(Lang.of().t("If one is hard to judge, register it with capitalist ask and end the turn; an unanswered question blocks the final report.\n", "难以判断的，用 capitalist ask 登记后结束回合；问题未答复前不能上报结束。\n"));
    return 1;
  }

  // 监工不在线：无人裁决，按现状结束并说明后续如何纠正。

  private closeWithoutSupervisor(root: string, id: string, note: string | undefined): number {
    const why = "监工未运行，无人裁决，按现状结束";
    const forced = DispatchWriteModel.of().settle(root, id, DISPATCH_STATUS.done, {note: note ? `${note}（${why}）` : why});
    if (!forced) {
      OutputUtils.die(Lang.of().t(`Dispatch not found or already closed: ${id}`, `派单不存在或已了结：${id}`));
      return 1;
    }
    const fw = forced.worker ? WorkersModel.of().loadWorker(root, forced.worker) : null;
    if (fw) WorkersModel.of().saveWorker(root, {...fw, status: WORKER_STATUS.done});
    LedgerModel.of().recordEvent(root, "dispatch_done", {
      dispatch: id,
      shard: forced.shard ?? "",
      worker: forced.worker ?? "",
      note: why,
      by: "self",
    });
    OutputUtils.write(Lang.of().t(`Supervisor is not running, so no verdict is possible. ${id} closed as-is.\n`, `监工未运行，无法裁决：${id} 已按现状结束。\n`));
    if (note) OutputUtils.write(Lang.of().t(`Note: ${note}\n`, `备注：${note}\n`));
    OutputUtils.write(Lang.of().t("After the supervisor starts, `capitalist tasks` shows it accepted. If that is wrong, reopen it from the board.\n", "监工启动后 `capitalist tasks` 会显示为已验收；若状态有误，可在看板重新打开该派单。\n"));
    return 0;
  }

  /**
   * 报“完成”不直接结束，先挂成待确认：标记已回报、写新增要求、投递 MQ 并唤醒监工。
   * @returns 派单记录；不存在或已了结时为 null，由调用方报错退出。
   */

  private submitReport(root: string, id: string, note: string | undefined, evidence: string, added: string) {
    const rv = DispatchWriteModel.of().markReported(root, id, note ?? "", evidence);
    if (!rv) return null;
    const w = rv.worker ? WorkersModel.of().loadWorker(root, rv.worker) : null;
    /*
     * 报完成不等于派单结束：监工裁决前派单仍视为进行中。若提前将进程标为 done，看板
     * 会直接显示“已完成”，而报告可能被退回重做。进程仍在等待裁决时保持运行态，
     * 退出后由监工回收；最终结束由监工裁决写入派单记录。
     */
    if (w && !(w.pid > 0 && ProcessStore.of().pidAlive(w.pid))) WorkersModel.of().saveWorker(root, {
      ...w,
      status: WORKER_STATUS.exited
    });
    /*
     * 用户在本派单执行期间新增或更正的要求记在派单上，而非并入 note。
     *
     * note 回答“派单是如何执行的”，`added_reqs` 回答“派单现在要做什么”。两者混为
     * 一段会使审阅者将新增要求误认为已完成项；分开记录后，监工审报告时能同时看到
     * 原要求与新增要求，并按后者验收。
     */
    if (added) {
      const lines = added
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      DispatchPatchModel.of().patchDispatch(root, id, {added_reqs: lines});
      LedgerModel.of().recordEvent(root, "dispatch_added_reqs", {
        dispatch: id,
        shard: rv.shard ?? "",
        worker: rv.worker ?? "",
        reqs: lines,
      });
    }
    /*
     * 先入队再写回报事件：上报消息号写入 `dispatch_reported` 事件，
     * 看板投影按编号对账。两份记录靠正文比对时，正文截断或改一个字就会重复显示。
     */
    const queued = this.queueReport(root, rv, note, evidence);
    LedgerModel.of().recordEvent(root, "dispatch_reported", {
      dispatch: id,
      shard: rv.shard ?? "",
      worker: rv.worker ?? "",
      note: note ?? "",
      added: added ? added.slice(0, 400) : "",
      evidence: evidence ? evidence.slice(0, 600) : "",
      ...(queued ? {msg: queued.id} : {}),
    });
    return {rv, queued};
  }

  /**
   * 上报入队：队列记录携带消息号。
   *
   * 队列写入失败不影响结束流程，审查是增强项而非前置条件：返回 null，回报事件不带编号，
   * 看板退回正文比对。
   */
  private queueReport(
    root: string,
    rv: ReturnType<DispatchWriteModel["markReported"]>,
    note: string | undefined,
    evidence: string,
  ): MqMessage | null {
    if (!rv) return null;
    try {
      // 证据只放证据。
      return MqModel.of().appendMq(root, {
        from: String(rv.worker ?? ""),
        dispatch: rv.id,
        shard: String(rv.shard ?? ""),
        kind: "done",
        severity: MQ_SEVERITY.warn,
        needs: MQ_NEEDS.none,
        text: String(note ?? "").trim() || "（工作进程未写说明）",
        ...(evidence ? {evidence} : {}),
      });
    } catch {
      return null;
    }
  }

  // 唤醒监工。等待发送完成：若不等待，CLI 退出会丢弃请求。
  private async wakeSupervisor(root: string): Promise<void> {
    try {
      await BoardClientGateway.of().wakeSupervisor(root).catch(() => false);
    } catch {
      // 唤醒失败时申报仍在队列里，监工下一轮自行读取。
    }
  }

  // 裁决结果的出口：只有验收成功返回 0。

  private printVerdict(
    root: string,
    id: string,
    verdict: "accepted" | "rejected" | "escalated" | "error" | "timeout" | "suspended",
  ): number {
    if (verdict === "accepted") {
      /*
       * 验收也要给出理由：等待裁决期间，监工对申报的答复只能随裁决返回（进程阻塞等待，不领取指令），
       * 只写“已验收”会让工作进程读不到答复。
       */
      OutputUtils.write(Lang.of().t(`Accepted. Dispatch closed.\n${this.verdictReason(root, id)}\n`, `监工已验收，本派单已结。\n${this.verdictReason(root, id)}\n`));
      return 0;
    }
    if (verdict === "rejected") {
      OutputUtils.write(Lang.of().t(`Report rejected. Do not re-dispatch; keep working in this process.\n${this.verdictReason(root, id)}\n`, `监工退回本次报告：不要重派，在当前进程继续处理。\n${this.verdictReason(root, id)}\n`));
      return 1;
    }
    if (verdict === "escalated") {
      OutputUtils.write(Lang.of().t(`Escalated to the user: ${id}\n${this.verdictReason(root, id)}\n`, `已转用户决策：${id}\n${this.verdictReason(root, id)}\n`));
      OutputUtils.write(Lang.of().t("It will not be re-dispatched. After the user answers, wake it from the board or with capitalist wake --user.\n", "本派单不再重派。用户答复后由看板唤醒，或执行 capitalist wake --user 后继续。\n"));
      return 1;
    }
    if (verdict === "error") {
      OutputUtils.write(Lang.of().t(`Error (not a rejection). Stop as recorded by the supervisor:\n${this.verdictReason(root, id)}\n`, `本派单出现异常（非打回），按监工记录停止当前操作：\n${this.verdictReason(root, id)}\n`));
      OutputUtils.write(Lang.of().t("Once the blocker is clear, describe it with capitalist ask. Do not open a new dispatch.\n", "确认受阻原因后，用 capitalist ask 说明，不要另开派单。\n"));
      return 0;
    }
    if (verdict === "suspended") {
      /*
       * 等待用户答复：监工已将问题挂给用户，本进程继续占用终端无意义。
       * 退出后原派单保留并发名额，用户答复到达时在同一会话上继续执行。
       */
      OutputUtils.write(Lang.of().t(
        "Waiting for the user's answer; this process stops here. The dispatch keeps its slot and resumes in the same session when the answer arrives.\n",
        "等待用户答复，本进程随后退出。派单继续占用并发名额，答复到达后沿用同一会话继续执行。\n",
      ));
      return 0;
    }
    OutputUtils.write(Lang.of().t("No verdict yet (the supervisor is busy). Do not re-report; keep working on what remains.\n", "裁决未出（监工正忙）。不要重复上报，继续完成剩余部分。\n"));
    OutputUtils.write(Lang.of().t("Blocked: capitalist ask \"<what blocks it>\" and stop. Finished: wait for the verdict; do not redo the same work.\n", "受阻时执行 capitalist ask \"<受阻原因>\" 后停止；完成后等待监工结论，不要重复执行同一工作。\n"));
    return 1;
  }

  // 报失败：直接结束派单并将进程标成 failed。

  private reportFailed(root: string, id: string, status: "done" | "failed", note: string | undefined): number {
    const d = DispatchWriteModel.of().settle(root, id, status, note ? {note} : {});
    if (!d) {
      OutputUtils.die(Lang.of().t(`Dispatch not found or already closed: ${id}`, `派单不存在或已了结：${id}`));
      return 1;
    }
    const worker = d.worker ?? "";
    const rec = worker ? WorkersModel.of().loadWorker(root, worker) : null;
    if (rec) {
      WorkersModel.of().saveWorker(root, {
        ...rec,
        status: WORKER_STATUS.failed,
        ...(rec.exit_code ? {} : {exit_code: -1}),
      });
    }
    LedgerModel.of().recordEvent(root, "dispatch_failed", {
      dispatch: id,
      shard: d.shard ?? "",
      worker,
      note: note ?? "",
      source: rec?.host === "manual" ? "manual" : "report",
    });
    OutputUtils.write(Lang.of().t(`Reported ${id}: ${status}${note ? `, ${note}` : ""}\n`, `已上报 ${id}：${status}${note ? `，${note}` : ""}\n`));
    if (rec) OutputUtils.write(Lang.of().t(`worker ${rec.id} marked failed\n`, `工作进程 ${rec.id} 已标记为失败\n`));
    return 0;
  }

  async cmdReport(p: Parsed): Promise<number> {
    const id = p.positional[0];
    if (!id) return this.reportUsage();
    const root = CommandContext.of().rootOrDie(p);
    const status = CommandArgs.of().flagString(p, "status") === DISPATCH_STATUS.failed ? DISPATCH_STATUS.failed : DISPATCH_STATUS.done;
    const note = CommandArgs.of().flagString(p, "note");
    const added = (CommandArgs.of().flagString(p, "added") ?? "").trim();
    const evidence = (CommandArgs.of().flagString(p, "evidence") ?? "").trim().slice(0, 4000);

    const outcomeCode = this.recordOutcomes(root, id, (CommandArgs.of().flagString(p, "outcome") ?? "").trim());
    if (outcomeCode !== null) return outcomeCode;

    const selfWorkerId = process.env.CAPITALIST_WORKER_ID ?? "";
    if (selfWorkerId) FileLockModel.of().releaseAll(root, selfWorkerId);
    if (status === DISPATCH_STATUS.done) {
      const askGateCode = this.reportAskGate(root, id);
      if (askGateCode !== null) return askGateCode;
    }
    if (status !== DISPATCH_STATUS.done) return this.reportFailed(root, id, status, note);

    // 报“完成”不直接结束，先挂成待确认。
    const restartGap = this.restartEvidenceGap(root, id);
    if (restartGap) return this.reportRestartGap(root, id, restartGap);
    const pendingCode = this.reportPendingGate(root, id);
    if (pendingCode !== null) return pendingCode;

    // 先判断监工是否在线：不在线时直接结束，避免无意义等待。
    if (!SupervisorRecordModel.of().isSupervisorAlive(root)) return this.closeWithoutSupervisor(root, id, note);

    const sent = this.submitReport(root, id, note, evidence, added);
    if (!sent) {
      OutputUtils.die(Lang.of().t(`Dispatch not found or already closed: ${id}`, `派单不存在或已了结：${id}`));
      return 1;
    }
    // 入队已在 submitReport 内完成，本命令只负责唤醒监工。
    await this.wakeSupervisor(root);
    OutputUtils.write(Lang.of().t(`Reported ${id}; waiting for the supervisor's verdict (it reviews the report and evidence before closing).\n`, `已上报完成 ${id}，等待监工裁决（监工审阅报告与证据后决定是否结束）\n`));
    if (note) OutputUtils.write(Lang.of().t(`Note: ${note}\n`, `说明：${note}\n`));
    if (added) OutputUtils.write(Lang.of().t(`New requirement recorded; review follows it: ${added.slice(0, 200)}\n`, `已记录新增要求，监工按最新要求审阅本派单：${added.slice(0, 200)}\n`));
    OutputUtils.write(Lang.of().t("The dispatch stays in flight until the verdict. Do not start another one for the same work.\n", "派单在监工裁决前仍视为进行中：不要为同一工作另开派单。\n"));

    /*
     * 等待时长由宿主为命令预留的时间决定：超时上限约 300s，保留 240s 收尾。
     * 宿主允许更长等待时，可通过 `CAPITALIST_REPORT_WAIT_MS` 调整；上限为 30 分钟，避免未结束的命令长期占用终端。
     */
    const waitMs = Math.min(Number(process.env.CAPITALIST_REPORT_WAIT_MS) || 240_000, 30 * 60_000);
    return this.printVerdict(root, id, await this.awaitVerdict(root, id, waitMs));
  }

  /**
   * 外部会话领单。
   *
   * 给没有可用 CLI 入口的宿主使用：worker 是用户另开的独立会话，通过本命令绑定到指定
   * 派单。领单是抢占式的，同一派单的第二个领取者会得到空结果。
   */

  cmdNext(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const d = DispatchTreeRules.of().firstOpenDispatch(root);
    if (!d) {
      OutputUtils.write(Lang.of().t("No dispatch to claim.\n", "没有待领的派单。\n"));
      return 0;
    }

    const session = CommandArgs.of().flagString(p, "session") ?? WorkerRegistryService.of().newWorkerId(root, d.id);
    const claimed = DispatchWriteModel.of().claimDispatch(root, d.id, session, session);
    if (!claimed) OutputUtils.die(Lang.of().t("Another worker just claimed it. Run capitalist next again.", "派单刚由其他工作进程领取，请重新执行 capitalist next。"));
    const now = new Date().toISOString();
    WorkersModel.of().registerWorker(root, {
      id: session,
      host: "manual",
      pid: process.pid,
      session,
      dispatch: claimed.id,
      shard: claimed.shard ?? "",
      started_at: now,
      heartbeat_at: now,
      heartbeat_ts: Date.now() / 1000,
      status: WORKER_STATUS.running,
      log: "",
    });

    OutputUtils.write(
      Lang.of().t(`Dispatch ${claimed.id} (${claimed.shard || "no shard"})\n`, `派单 ${claimed.id}（${claimed.shard || "不分片"}）\n`) +
      `${claimed.action}\n\n` +
      `${GroundingPromptService.of().buildGroundingBlock(claimed).join("\n")}\n\n` +
      Lang.of().t(`When done: capitalist report ${claimed.id} done --note "<what was done>" --evidence "<deliverable / checks / result>"\n`, `完成后：capitalist report ${claimed.id} done --note "<完成内容>" --evidence "<产出物路径、验证方式与结果>"\n`) +
      Lang.of().t(`Blocked: capitalist ask "<question>" or capitalist block <type> "<what blocks it>"\n`, `受阻：capitalist ask "<问题>" 或 capitalist block <类型> "<受阻原因>"\n`),
    );
    return 0;
  }

  /**
   * 唤醒暂停的派单。
   *
   * 省略目标时唤醒本任务根全部暂停派单。目标写法与 `capitalist cancel` 一致：派单 id、分片名
   * 或 `shard:<名>`。唤醒只解除暂停标记，不改任务树、不清除重派计数；唤醒后的派单按正常队列顺序
   * 参与调度，失败仍按原有退避与上限重派。
   */

  cmdWake(p: Parsed): number {
    const root = CommandContext.of().rootOrDie(p);
    const target = String(p.positional[0] ?? "").trim();

    // 唤醒目标为上次中断的旧派单，可能已经过时；与 capitalist resume 一致，唤醒需要用户动作。
    if (!CommandArgs.of().flagBool(p, "user") && !(process.stdin.isTTY && process.stdout.isTTY)) {
      OutputUtils.write(
        Lang.of().t(
          "Waking a paused dispatch needs a user action.\n" +
          "Not running in an interactive terminal, so it stays paused.\n" +
          "To wake it explicitly: capitalist wake --user [<dispatch-id|shard>], or wake it from the board.\n",
          "拒绝：唤醒暂停的派单需要用户动作。\n" +
          "当前不在交互终端（命令由宿主会话代为执行），按启动规则保持暂停。\n" +
          "用户明确要求唤醒时：capitalist wake --user [<派单id|分片>]；或由用户在看板逐个唤醒。\n",
        ),
      );
      return 1;
    }

    const paused = DispatchReadsModel.of().pausedDispatches(root);
    if (paused.length === 0) {
      OutputUtils.write(Lang.of().t("No paused dispatches.\n", "没有处于暂停状态的派单。\n"));
      return 0;
    }

    const picked = target
      ? paused.filter(
        (d) =>
          d.id === target ||
          String(d.shard ?? "") === target ||
          `shard:${String(d.shard ?? "")}` === target,
      )
      : paused;
    if (picked.length === 0) {
      OutputUtils.write(Lang.of().t(`No matching paused dispatch: ${target}\n`, `没有匹配的暂停派单：${target}\n`));
      OutputUtils.write(Lang.of().t(`Paused: ${paused.map((d) => d.id).join(", ")}\n`, `暂停中：${paused.map((d) => d.id).join("、")}\n`));
      return 1;
    }

    const lines: string[] = [];
    for (const d of picked) {
      const r = DispatchWriteModel.of().wakeDispatch(root, d.id);
      if (!r) continue;
      lines.push(`${r.id}  ${r.from === r.to ? r.to : Lang.of().t(`${r.from} -> ${r.to}`, `${r.from} 改为 ${r.to}`)}`);
      LedgerModel.of().recordEvent(root, "dispatch_wake", {
        dispatch: r.id,
        shard: d.shard ?? "",
        from: r.from,
        to: r.to,
        by: "user",
      });
    }
    OutputUtils.write(Lang.of().t(`${lines.length} dispatch(es) woken; they join the queue from the next round.\n`, `已唤醒 ${lines.length} 个派单，下一轮进入队列。\n`));
    for (const line of lines) OutputUtils.write(`  ${line}\n`);
    if (existsSync(runtimeLoc.pause(root))) {
      OutputUtils.write(Lang.of().t("Global pause is still in effect (.capitalist/runtime/pause.json); run capitalist resume before dispatching.\n", "全局暂停仍有效（.capitalist/runtime/pause.json），执行 capitalist resume 后才会派单。\n"));
    }
    return 0;
  }

  /**
   * 列出工作进程与监工状态。
   *
   * `--json` 输出原始记录。
   */

  cmdWorkers(p: Parsed): number {
    // 带进程号时输出该进程的详情与动作时间线；详情实现在 RecordsCommand，本方法只做入口分流。
    if (String(p.positional[0] ?? "").trim()) return RecordsCommand.of().cmdWorker(p);

    const root = CommandContext.of().rootOrDie(p);
    const rows = WorkersModel.of().listWorkers(root);

    if (CommandArgs.of().flagBool(p, "json")) {
      OutputUtils.writeJson(rows);
      return 0;
    }
    if (rows.length === 0) {
      OutputUtils.write(Lang.of().t("No worker records\n", "没有工作进程记录\n"));
      return 0;
    }
    for (const w of rows) {
      const mode = w.mode === "visible" ? Lang.of().t("  [window]", "  [窗口]") : "";
      OutputUtils.write(
        `${w.id}  ${w.status.padEnd(8)}  pid ${String(w.pid).padEnd(7)}  ${w.host.padEnd(9)}  ${w.shard || "-"}  ${w.dispatch}${mode}\n`,
      );
      // 退出或失败的 worker 附一句原因：只显示 exited 会让使用者不得不翻阅日志。
      if (w.status === WORKER_STATUS.exited || w.status === WORKER_STATUS.failed) {
        const why = this.workerExitReason(root, w);
        if (why) OutputUtils.write(`  ↳ ${why}\n`);
      }
    }
    const supervisorRec = SupervisorRecordModel.of().loadSupervisor(root);
    const supervisorInfo = SupervisorRowRules.of().displayState(root);
    if (supervisorRec) {
      OutputUtils.write(
        Lang.of().t(
          `\nSupervisor: ${SupervisorRowRules.LABELS[supervisorInfo.state]} (pid ${supervisorInfo.pid}) ${supervisorInfo.detail}, concurrency ${supervisorRec.max_workers}\n`,
          `\n监工：${SupervisorRowRules.LABELS[supervisorInfo.state]}（pid ${supervisorInfo.pid}）${supervisorInfo.detail}，并行度 ${supervisorRec.max_workers}\n`,
        ),
      );
    }
    return 0;
  }

  /**
   * 中断指定工作进程。
   *
   * 中断按用户取消处理：终止进程并将派单置为 canceled（操作者记 user），两步均在
   * WorkerControlService.stopWorker 中完成。只标记工作进程而不结束派单会留下 claimed 占位记录，
   * 监工误判仍有人执行，界面持续显示进行中。
   */

  cmdStopWorker(p: Parsed): number {
    const id = p.positional[0];
    if (!id) OutputUtils.die(Lang.of().t("Usage: capitalist stop-worker <worker-id> [--requeue] | capitalist stop-worker --help", "用法：capitalist stop-worker <worker-id> [--requeue] | capitalist stop-worker --help"));
    const root = CommandContext.of().rootOrDie(p);
    const requeue = CommandArgs.of().flagBool(p, "requeue");
    const reason = CommandArgs.of().flagString(p, "reason") ?? "";
    const r = WorkerControlService.of().stopWorker(root, id, {requeue, ...(reason ? {reason} : {})});
    if (!r) OutputUtils.die(Lang.of().t(`No such worker: ${id} (see capitalist workers)`, `没有工作进程记录：${id}（用 capitalist workers 查看现有工作进程）`));

    const termNote = r.killed ? Lang.of().t(", SIGTERM sent", "，已发送 SIGTERM") : r.alreadyTerminal ? Lang.of().t(", already in terminal state", "，进程已处于终态") : Lang.of().t(", process gone or unkillable", "，进程已不在或无法终止");
    OutputUtils.write(
      Lang.of().t(`Worker ${r.id} (pid ${r.pid}) stopped${termNote}.\n`, `已中断工作进程 ${r.id}（pid ${r.pid}）${termNote}。\n`) +
      (r.dispatch
        ? requeue
          ? Lang.of().t(`Dispatch ${r.dispatch} requeued; it restarts next round.\n`, `派单 ${r.dispatch} 已退回待派队列，下一轮重新启动。\n`)
          : Lang.of().t(`Dispatch ${r.dispatch} canceled by user.\n`, `派单 ${r.dispatch} 已取消（操作者：用户）。\n`)
        : Lang.of().t("This worker had no open dispatch.\n", "该工作进程没有关联的未结派单。\n")) +
      (requeue
        ? Lang.of().t("Effect: the dispatch is re-dispatched next round; the session continues on the same thread with history intact.\n", "影响：派单下一轮重新派发，沿用原会话续接，会话历史保留。\n")
        : Lang.of().t("Effect: the dispatch stays canceled; the supervisor will not re-dispatch it unless the user asks to.\n", "影响：派单保持已取消状态，监工不会自动重派；需要重新运行时，由用户明确要求重派。\n")),
    );
    return 0;
  }

  /**
   * 取消任务：`capitalist cancel <派单id|worker-id|分片>`（`close` 是旧名，保留兼容）。
   *
   * 与 `stop-worker` 的区别在于调度后果：前者按失败结束，下一轮调度会重派；后者置为终态
   * `canceled`，调度层不再重新派单。排队中的派单没有进程，因此只需执行“取消”这一步。
   */

  cmdCancel(p: Parsed): number {
    const target = p.positional[0];
    if (!target) OutputUtils.die(Lang.of().t('Usage: capitalist cancel <dispatch-id|worker-id|shard> [--reason "why"]', '用法：capitalist cancel <派单id|worker-id|分片> [--reason "<原因>"]'));
    const root = CommandContext.of().rootOrDie(p);
    const reason = CommandArgs.of().flagString(p, "reason") ?? "";
    const r = TakeoverService.of().cancelTask(root, target, {reason, by: ACTOR.user});
    if (!r) {
      OutputUtils.die(
        Lang.of().t(
          `Nothing to cancel: ${target} (check the board queue or capitalist workers; dispatches already done / failed / canceled cannot be canceled again)`,
          `没有可取消的派单：${target}（用看板任务队列或 capitalist workers 查看；已 done / failed / canceled 的派单不能再取消）`,
        ),
      );
    }
    if (CommandArgs.of().flagBool(p, "json")) {
      OutputUtils.writeJson({ok: true, ...r});
      return 0;
    }
    const where = r.shard ? `${r.shard}` : Lang.of().t("(whole task)", "整个任务根");
    OutputUtils.write(
      Lang.of().t(`Canceled ${r.dispatch} (${where}), ${r.from} -> canceled.\n`, `已取消 ${r.dispatch}（${where}），原状态 ${r.from} -> canceled。\n`) +
      (r.worker
        ? Lang.of().t(`Worker ${r.worker} (pid ${r.pid}) ${r.killed ? "SIGTERM sent" : "already terminal or gone"}.\n`, `工作进程 ${r.worker}（pid ${r.pid}）${r.killed ? "已发送 SIGTERM" : "已处于终态或已不在"}。\n`)
        : Lang.of().t("It was still queued with no process and has been removed from the queue.\n", "派单还在排队，没有运行中的进程，已从队列撤下。\n")) +
      Lang.of().t("Record: .capitalist/inbox/dispatch.jsonl now has it canceled (done_at / canceled_by / note), and directives aimed at it are no longer delivered (otherwise the dispatch would be set back to open); event dispatch_canceled written to .capitalist/ledger/events.jsonl.\n", "记录：.capitalist/inbox/dispatch.jsonl 已写入 canceled 状态及 done_at、canceled_by、note 字段；指向该派单的指令不再投递，避免派单被重新置为 open；事件 dispatch_canceled 已写入 .capitalist/ledger/events.jsonl。\n") +
      Lang.of().t("Effect: no re-dispatch. To reopen: capitalist update inbox/dispatch <id> status open.\n", "影响：监工不再重新派单；如需重开，执行 capitalist update inbox/dispatch <id> status open。\n"),
    );
    return 0;
  }

  // 手动插队：`capitalist promote <派单id|worker-id|分片>`。

  cmdPromote(p: Parsed): number {
    const raw = p.positional[0];
    if (!raw) OutputUtils.die(Lang.of().t("Usage: capitalist promote <dispatch-id|worker-id|shard|#task-no>", "用法：capitalist promote <派单id|worker-id|分片|#任务号>"));
    const root = CommandContext.of().rootOrDie(p);
    const noM = /^\s*#\s*(\d{1,4})\b/.exec(raw);
    const byNo = noM ? ThreadNoService.of().dispatchOfThreadNo(root, Number(noM[1])) : undefined;
    const target = byNo ? String(byNo.id) : raw;
    const r = TakeoverService.of().promoteTask(root, target, {by: "user"});
    if (!r) OutputUtils.die(Lang.of().t(`No such dispatch: ${raw} (see capitalist tasks or the board queue)`, `未找到派单：${raw}（用 capitalist tasks / 看板任务队列查看派单 id）`));
    if (!r.ok) OutputUtils.die(Lang.of().t(`Promote failed: ${r.reason}`, `插队失败：${r.reason}`));

    if (CommandArgs.of().flagBool(p, "json")) {
      OutputUtils.writeJson({...r});
      return 0;
    }
    const where = r.shard ? `${r.shard}` : Lang.of().t("(whole task)", "整个任务根");
    const live = WorkersModel.of().listWorkers(root).filter((w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting).length;
    const cap = Math.max(1, Number(SupervisorRecordModel.of().loadSupervisor(root)?.max_workers ?? 1) || 1);
    OutputUtils.write(
      Lang.of().t(
        `Promoted ${r.dispatch} (${where})${r.already ? " (already at front, refreshed)" : ""}; skipped ${r.ahead} queued dispatch(es).\n`,
        `已置顶 ${r.dispatch}（${where}）${r.already ? "（重复置顶，已刷新到队首）" : ""}：越过 ${r.ahead} 个排队中的派单。\n`,
      ) +
      (r.behind
        ? Lang.of().t(`An immediate-run dispatch (${r.behind}) is running; this one waits at the front and starts when it finishes.\n`, `立即执行派单 ${r.behind} 正在运行，本派单在队首等待，待其结束后启动。\n`)
        : live < cap
          ? Lang.of().t(`${live}/${cap} slots free; the process starts next round (within 5 s).\n`, `当前 ${live}/${cap} 个并发名额空闲，工作进程将在下一轮启动（5 秒内）。\n`)
          : Lang.of().t(`${live}/${cap} slots busy: the supervisor suspends one running task to free a slot (shown as “yielded”); it resumes in order afterwards.\n`, `当前 ${live}/${cap} 个并发名额均已占用：监工将挂起一个运行中的任务以释放并发名额，挂起的任务显示“已让位”，结束后按原顺序恢复。\n`)) +
      Lang.of().t("Record: urgent / promoted_at / promoted_by written to .capitalist/inbox/dispatch.jsonl; event dispatch_promoted recorded.\n", "记录：.capitalist/inbox/dispatch.jsonl 已写入 urgent、promoted_at、promoted_by 字段，事件 dispatch_promoted 已记录。\n"),
    );
    return 0;
  }

}
