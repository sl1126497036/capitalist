/**
 * 被拒指令的补救：由监工换一条能执行的做法重试，重试仍失败才交给用户。
 * 补救指令记 `via: "capitalist"` 与 `recover_of` / `recover_n`，下一轮调度照常执行；
 * 到上限写一条卡点说明：监工的职责是替用户将事做完，而非将问题退回给用户。
 */

import {LedgerModel} from "../../model/record/LedgerModel";
import {SupervisorRecordModel} from "../../model/record/SupervisorRecordModel";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {TasksModel} from "../../model/record/TasksModel";
import {DirectService, SupervisorDirective, SupervisorResult} from "../channel/DirectService";
import {ChatAskService} from "../channel/ChatAskService";
import {BrainLaneService} from "../judge/BrainLaneService";
import {SupervisorModelService} from "../judge/SupervisorModelService";
import {TermsService} from "../context/TermsService";

// 补救可用的动作：不包含 diagnose / fix 这类会另起工作进程的动作，指令被拒多因参数或状态问题。
export const RECOVER_ACTIONS = [
  "amend",
  "redo",
  "retry",
  "dispatch",
  "cancel",
  "queue",
  "promote",
  "wake",
  "ask",
  "pause",
  "resume",
  "concurrency",
] as const;

// 补救的下一步：执行一条指令，或说明监工做不到什么。
export type Plan = { kind: "action"; cmd: string } | { kind: "escalate"; text: string };

export class DirectiveRecoveryService {
  private static instance: DirectiveRecoveryService | null = null;

  static of(): DirectiveRecoveryService {
    return (DirectiveRecoveryService.instance ??= new DirectiveRecoveryService());
  }

  // 同一链最多补救几次；达到上限即转交用户。
  static readonly LIMIT = 2;
  private static readonly DEDUPE_MS = 5 * 60_000;
  private static readonly KEEP = 200;

  /**
   * 计划器：默认询问模型挑选一条指令。用例可替换，避免网络与超时影响断言节奏。
   */
  planner: (d: SupervisorDirective, reason: string, root: string) => Promise<Plan> = (d, reason, root) => {
    // 用例中不调用宿主模型：一次调用要起外部进程，遗漏收尾会留下常驻的 node 进程。
    if (process.env.NODE_TEST_CONTEXT) return Promise.resolve({kind: "escalate", text: ""});
    return this.plan(root, d, reason);
  };

  // 补救依次生成：几条指令同一轮被拒时不必并发起多个模型进程。
  chain: Promise<void> = Promise.resolve();
  // 同一指令、同一原因只补救一次。
  private recent = new Map<string, number>();

  /**
   * 拒绝后登记一次补救。不等待模型返回，调用方按轮次继续执行。
   */
  recover(root: string, d: SupervisorDirective, res: SupervisorResult): void {
    const reason = String(res.reason ?? "").trim();
    if (res.ok || !reason) return;
    const key = `${d.id}|${reason}`.slice(0, 300);
    const now = Date.now();
    const seen = this.recent.get(key) ?? 0;
    if (now - seen < DirectiveRecoveryService.DEDUPE_MS) return;
    this.recent.set(key, now);
    this.prune(now);
    this.chain = this.chain
      .then(() => this.step(root, d, reason))
      .catch(() => {
        // 补救是补充动作，失败不影响调度；原因已经随 `supervisor_cmd` 落盘。
      });
  }

  private prune(now: number): void {
    if (this.recent.size <= DirectiveRecoveryService.KEEP) return;
    for (const [k, ts] of this.recent) {
      if (now - ts >= DirectiveRecoveryService.DEDUPE_MS) this.recent.delete(k);
    }
  }

  // 达到上限直接写卡点；未达上限则询问模型应改用哪条指令。
  private async step(root: string, d: SupervisorDirective, reason: string): Promise<void> {
    const n = Math.max(0, Number(d.recover_n ?? 0));
    if (n >= DirectiveRecoveryService.LIMIT) {
      this.escalate({root, d, reason, n});
      return;
    }
    const plan = await this.planner(d, reason, root);
    if (plan.kind === "action") {
      this.enqueue({root, d, cmd: plan.cmd, n: n + 1, reason});
      return;
    }
    this.escalate({root, d, reason, n, text: plan.text});
  }

  /**
   * 让模型在可用做法里挑选一条能执行的指令。
   * 无法判断时让模型明确说明——补救指令执行失败会让链多走一轮，代价高于询问。
   */
  private async plan(root: string, d: SupervisorDirective, reason: string): Promise<Plan> {
    const prompt = [
      "一条调度指令未执行。你是监工，要自己将这件事做完：选择一条能执行的做法重试，不要交给用户决定。",
      "",
      `【指令】${d.action || "（未识别）"} ${d.arg || ""}`.trim(),
      `【原文】${String(d.text || "").slice(0, 200) || "（无）"}`,
      `【拒绝原因】${reason.slice(0, 300)}`,
      "",
      "【派单现状，最近 20 条】",
      this.snapshot(root),
      "",
      `可用做法：${RECOVER_ACTIONS.join("、")}。`,
      "写法示例：amend #01 改成 <新要求>；dispatch <要做什么，直接写任务说明>；redo #01；cancel #01。",
      "重派（redo / retry）只接任务号，即上面快照每行开头的 `#号`；派单号（如 `96-1`）与会话键（如 `x96-1`）都是历史标识，不能当参数。",
      "",
      "输出一行，二选一：",
      "ACTION: <完整指令，能直接执行>",
      "ESCALATE: <一句话，说明监工确实做不到什么、需要用户定什么>",
      "只有确实无法执行（例如缺少只有用户能提供的内容）才 ESCALATE。不写解释，不调用工具。",
    ].join("\n");

    const r = await ChatAskService.of().askModel({
      prompt,
      sessionId: BrainLaneService.of().brainSessionOf(root, `capitalist-directive-recover-${d.id}`).id,
      cwd: root,
      timeoutMs: 45_000,
      // 选一条指令，不需要高强度推理。
      effort: "low",
      model: SupervisorModelService.of().supervisorModelOf(root),
    });
    if (!r.ok) return {kind: "escalate", text: ""};
    return this.parsePlan(r.text);
  }

  // 只认首行 `ACTION: …` / `ESCALATE: …`；其余一律按无法说明处理，转交用户。
  parsePlan(text: string): Plan {
    const line = String(text ?? "")
      // 模型偶尔加代码块围栏：去掉围栏行，内容照常参与解析。
      .replace(/^```[a-z]*$/gim, "")
      .split(/\r?\n/)
      .map((x) => x.trim())
      .find((x) => /^(ACTION|ESCALATE)\s*[:：]/i.test(x));
    if (!line) return {kind: "escalate", text: ""};
    const body = line.replace(/^(ACTION|ESCALATE)\s*[:：]\s*/i, "").trim();
    if (!/^ACTION\s*[:：]/i.test(line)) return {kind: "escalate", text: body.slice(0, 240)};
    const cmd = body.replace(/\s+/g, " ").trim().slice(0, 500);
    const action = /^([a-z]+)\b/i.exec(cmd)?.[1]?.toLowerCase() ?? "";
    if (!(RECOVER_ACTIONS as readonly string[]).includes(action)) return {kind: "escalate", text: ""};
    return {kind: "action", cmd};
  }

  private enqueue(job: { root: string; d: SupervisorDirective; cmd: string; n: number; reason: string }): void {
    const {root, d, cmd, n, reason} = job;
    const action = /^([a-z]+)\b/i.exec(cmd)?.[1]?.toLowerCase() ?? "";
    const arg = cmd.slice(action.length).trim();
    const got = DirectService.of().appendSupervisorDirective(root, {
      text: cmd,
      action,
      arg,
      via: "capitalist",
      recover_of: d.id,
      recover_n: n,
      /*
       * 补救调整执行方式而非更换任务：继承原指令由 LLM 生成的标题与验收判据。
       * 若丢失，建单将退化为正文摘要兜底，此前曾将标题兜底为“新任务”占位。
       */
      ...(action === "dispatch" && d.title ? {title: d.title} : {}),
      ...(action === "dispatch" && d.acceptance ? {acceptance: d.acceptance} : {}),
    });
    if (!got.ok) {
      this.escalate({root, d, reason, n});
      return;
    }
    const from = TermsService.of().zhCommand(d.action || "");
    const to = TermsService.of().zhCommand(action);
    LedgerModel.of().recordEvent(root, "supervisor_recover", {
      text: `${from} ${d.arg || ""} 未执行，改用 ${to} ${arg}`.trim(),
      directive: d.id,
      action,
      arg,
      cmd,
      attempt: n,
      reason: reason.slice(0, 300),
      from: "supervisor",
      tick: SupervisorRecordModel.of().loadSupervisor(root)?.ticks ?? 0,
    });
  }

  // 达到上限或模型明确做不到：将卡点写进监工流，用户在此回复一条指令即可继续。
  private escalate(job: { root: string; d: SupervisorDirective; reason: string; n: number; text?: string }): void {
    const {root, d, reason, n, text} = job;
    const head = `${TermsService.of().zhCommand(d.action || "")} ${d.arg || ""}`.trim();
    const tried = n > 0 ? `已换做法补救 ${n} 次仍未成功，` : "";
    const body = String(text ?? "").trim();
    const line = body || `${head} 未执行：${reason}`;
    LedgerModel.of().recordEvent(root, "supervisor_followup", {
      directive: d.id,
      action: d.action || "",
      arg: d.arg,
      reason: reason.slice(0, 300),
      text: `【需要你定】${tried}${line}`.slice(0, 300),
      from: "supervisor",
      tick: SupervisorRecordModel.of().loadSupervisor(root)?.ticks ?? 0,
    });
  }

  // 派单快照：任务号、状态、标题，供模型挑选一条能执行的指令。
  // 派单号不进快照：可选做法一律按任务号定位，两列编号并排只会引出 `#96-1` 这种拼接参数。
  private snapshot(root: string): string {
    const rows = DispatchReadsModel.of().readDispatches(root).slice(-20);
    if (rows.length === 0) return "（尚无派单）";
    return rows
      .map((r) => {
        const no = TasksModel.of().taskNoOfDispatchId(String(r.id));
        const what = String(r.action ?? "").replace(/\s+/g, " ").slice(0, 24);
        return `#${no || "?"} ${String(r.status ?? "")} ${what}`;
      })
      .join("\n");
  }
}
