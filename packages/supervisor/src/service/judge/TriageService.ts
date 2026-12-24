// 监工调度层：按申报与证据产出 `TriageVerdict`，动作由 `TickService` 执行。模型通道不可用或输出无法解析时返回 `continue`。
// 需要用户裁决时，问句与选项由模型在同一次输出里给出；代码自身识别卡住的三处（重做超限、上报无人裁决、子树级联失败）
// 先写一条 `ask_pending` 事件，由 {@link composePendingAsks} 补生成问题。

import {MQ_NEEDS, MQ_SEVERITY, type MqMessage, type MqSeverity} from "../../model/dispatch/MqModel";
import {InboxModel} from "../../model/dispatch/InboxModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {ledger as ledgerLoc} from "../../model/record/PathLayoutModel";
import {TailUtils} from "../../kernel/util/TailUtils";
import {BrainService, type BrainAction, type BrainAsk} from "./BrainService";
import {JudgeCloseOutService} from "./JudgeCloseOutService";
import {ANSWER_OUTCOME, AskAnswerRules, type AnswerOutcome} from "../../domain/ask/AskAnswerRules";


export type TriageDecision =
  | "continue" /* 不影响推进，仅记录 */
  | "nudge" /* 方向或做法偏离：给出纠正说明，工作进程继续执行 */
  | "requeue" /* 做法不可行：重开并改用其他做法 */
  | "pause_shard" /* 暂停该分片 */
  | "escalate" /* 需人工裁决：红线、权限、需求冲突 */
  | "accept" /* 报告审查通过 */
  | "reject";

/* 报告审查不通过，打回 */

export interface TriageVerdict {
  decision: TriageDecision;
  why: string;
  // `nudge` / `reject` 时送达工作进程的文本，写入 direct 队列，下一次派单生效。
  say?: string;
  // `escalate` 时的问句与选项，由模型给出；缺失时由调用方按自由作答处理。
  ask?: BrainAsk;
  // 模型判定的严重度，覆盖申报方自报值。
  severity?: MqSeverity;
  // 解析或通道失败时置 true，调用方回退到确定性流程，不执行动作。
  fallback?: boolean;
  // `fallback` 的具体原因，随事件与界面答复一并传递。
  error?: string;
}


export interface TriageInput {
  root: string;
  msg: MqMessage;
  // 本次申报所属派单 id，用于把判定过程进度挂到对应工作进程气泡；缺失时只显示在监工状态行。
  dispatchId?: string;
  // 本派单的原始任务（派单 action），供判断执行偏差。
  action: string;
  // 同一分片/同一派单最近的失败次数。
  failures: number;
  // 当前运行的进程数 / 并行度上限。
  live: number;
  capacity: number;
  // 本派单的验收判据（随派单下发），调度层据此判断报告是否足以结束；空串表示未声明，按通用规则审查。
  acceptance?: string;
  // 最近的失败原因（截断）。
  recent: string[];
  // 工作进程在报告中承认的执行期间新增/更正要求（`capitalist report --added`），供按最新规则审查。
  addedReqs?: string[];
  // 报告证据（`capitalist report --evidence`）；优先取 `msg.evidence`，两者均无时按“只有自述”处理。
  evidence?: string;
  // 代码采集的工作区版本控制变动；非版本控制目录下为空数组，段不占位。
  workspace?: string[];
  // 用户针对本派单的定向插话，时间正序。
  userWords?: string[];
  /** 逐条对账材料：系统按送达记录列全的每条要求及工作进程结论，与 {@link addedReqs} 的自行申报不同；未给结论记为“未给结论”。 */
  directiveLedger?: string[];
  /**
   * 本派单上报等裁决期间监工答复的标准。那段窗口里进程阻塞在 report 的等待循环里、不领取指令，
   * 答复只能随本次裁决交回；判定须按这条标准给出结论，不得与之相反。
   */
  pendingReply?: string;
}

// 一条生成的提问：问句为空表示模型未产出可用问句，由调用方按自由作答登记。
export interface AskDraft {
  question: string;
  options: string[];
  why: string;
  fallback: boolean;
  error?: string;
}

// 一条待生成的提问，读自 `ask_pending` 事件。
interface PendingAsk {
  key: string;
  cause: string;
  dispatch: string;
  shard: string;
  summary: string;
  facts: string[];
}

// 用户答复判定的预算：答复落地在 AnswerService 中串行执行，需要快速收敛。
// 总时长刻意略短于 AnswerService 的 120s 外层兜底，使判定通道先超时返回并在 finally 清理过程进度，避免气泡残留。
const ANSWER_JUDGE_IDLE_MS = 90_000;
const ANSWER_JUDGE_MAX_MS = 110_000;

export class TriageService {
  private static instance: TriageService | null = null;

  static of(): TriageService {
    return (TriageService.instance ??= new TriageService());
  }

  // 补生成提问是否在进行：判定要几十秒，不能让调度轮次停下来等待该判定。
  private inFlight: Promise<void> | null = null;

  // 本次进程已登记过的待生成提问。事件流按 `ask_key` 去重，该集合只用于避免重复写行。
  private askedPending = new Set<string>();

  // 生成一条问句与选项。供代码识别三处卡点使用：上述卡点无判定上下文，问句不能替用户拟定。
  // 通道不可用或输出不含问句时 `fallback` 为 true，调用方以事由摘要按自由作答登记：模型通道不可用也要让用户看到卡点。
  async composeAsk(input: { root: string; question: string; facts: string[]; dispatchId?: string }): Promise<AskDraft> {
    const r = await BrainService.of().decide({
      root: input.root,
      question: input.question,
      facts: input.facts,
      ...(input.dispatchId ? {dispatchId: input.dispatchId} : {}),
      actions: [
        {
          name: "ask",
          desc:
            "就当前事项向用户提问：QUESTION 写一句问清用户要决定什么的话，OPTION 提供 2–4 条用户可执行的选项；" +
            "列不出有意义的选项时只写 QUESTION",
          askable: true,
        },
      ],
      session: "capitalist-brain-ask-user",
    });
    if (r.fallback) return {question: "", options: [], why: "", fallback: true, error: String(r.error ?? "")};
    const first = r.actions[0];
    const question = String(first?.ask?.question ?? first?.arg ?? "").trim();
    if (!question) return {question: "", options: [], why: "", fallback: true, error: "模型未给出问句"};
    return {
      question: question.slice(0, 200),
      options: (first?.ask?.options ?? []).slice(0, 4),
      why: String(first?.why ?? "").slice(0, 200),
      fallback: false,
    };
  }

  // 补生成待提问：扫事件尾部，找出只写了 `ask_pending`、尚未 `ask_composed` 的条目，逐条生成问题。
  // 用事件流当队列：触发点在同步代码里（tick 阶段、裁决落地）无法等待模型，重启后事件仍在，下一轮继续补生成。
  // 同一时刻只处理一批，不占调度轮次。
  composePendingAsks(root: string, out: (s: string) => void): Promise<void> {
    const busy = TriageService.of().inFlight;
    if (busy) return busy;
    const pending = TriageService.of().pendingAskFacts(root);
    if (pending.length === 0) return Promise.resolve();
    const run = (async () => {
      for (const item of pending) {
        try {
          await TriageService.of().composeOne(root, item, out);
        } catch (err) {
          // 当前提问生成失败，清除登记标记，下一轮重试；否则该事项再也不会出现在用户面前。
          TriageService.of().askedPending.delete(`${root}\u0000${item.key}`);
          out(`[监工] 生成提问失败（${item.key}）：${String((err as Error)?.message ?? err).slice(0, 120)}`);
        }
      }
    })();
    TriageService.of().inFlight = run;
    void run.finally(() => {
      TriageService.of().inFlight = null;
    });
    return run;
  }

  // 一条待提问的落地：登记问题并标记已生成；无法生成问句时按事由摘要登记自由作答。
  private async composeOne(root: string, item: PendingAsk, out: (s: string) => void): Promise<void> {
    const draft = await TriageService.of().composeAsk({
      root,
      question: item.summary,
      facts: item.facts,
      dispatchId: item.dispatch,
    });
    const question = draft.question || item.summary;
    const options = draft.question ? draft.options : [];
    const ask = InboxModel.of().appendAsk(root, {
      question,
      detail: item.facts.join("\n"),
      ...(options.length >= 2 ? {kind: "choice" as const, options} : {kind: "question" as const}),
      allowNote: true,
      ...(item.shard ? {shard: item.shard} : {}),
      ...(item.dispatch ? {dispatch: item.dispatch} : {}),
      by: "supervisor",
    });
    LedgerModel.of().recordEvent(root, "ask_composed", {
      ask_key: item.key,
      ask,
      dispatch: item.dispatch,
      cause: item.cause,
      fallback: draft.fallback === true,
      error: draft.error ?? "",
    });
    out(`[监工] 已登记待裁决问题 ${ask}（${item.cause}）：${question.replace(/\s+/g, " ").slice(0, 60)}`);
  }

  // 尚未补出问句的待提问所属派单：上述派单仍在等待同一个问题，调度不应将该类派单退回重派。
  pendingDispatches(root: string): string[] {
    return TriageService.of().pendingAskFacts(root).map((x) => x.dispatch).filter(Boolean);
  }

  // 未完成补生成的条目：同一事项只取第一条，按出现顺序返回。
  private pendingAskFacts(root: string): PendingAsk[] {
    const rows = TailUtils.of().tailJsonRows(ledgerLoc.events(root), Number.POSITIVE_INFINITY, 262_144);
    const done = new Set<string>();
    const seen = new Map<string, PendingAsk>();
    for (const e of rows) {
      const name = String(e.event ?? e.kind ?? "");
      const key = String(e.ask_key ?? "");
      if (!key) continue;
      if (name === "ask_composed") {
        done.add(key);
        seen.delete(key);
        continue;
      }
      if (name !== "ask_pending" || done.has(key) || seen.has(key)) continue;
      seen.set(key, {
        key,
        cause: String(e.cause ?? ""),
        dispatch: String(e.dispatch ?? ""),
        shard: String(e.shard ?? ""),
        summary: String(e.summary ?? "").slice(0, 200),
        facts: Array.isArray(e.facts) ? e.facts.map((x) => String(x)).slice(0, 12) : [],
      });
    }
    return [...seen.values()];
  }

  // 登记一条待生成的提问。同步、只写事件：触发点在 tick 阶段和裁决落地里，无法等待模型。
  // 问句与选项由 {@link composePendingAsks} 在后台补生成；`key` 相同表示同一事项，只生成一条。
  recordAskPending(
    root: string,
    input: { key: string; cause: string; summary: string; facts: string[]; dispatch?: string; shard?: string },
  ): void {
    const stamp = `${root}\u0000${input.key}`;
    if (this.askedPending.has(stamp)) return;
    this.askedPending.add(stamp);
    LedgerModel.of().recordEvent(root, "ask_pending", {
      ask_key: input.key,
      cause: input.cause,
      summary: input.summary.slice(0, 200),
      facts: input.facts.map((x) => String(x).slice(0, 400)).slice(0, 12),
      ...(input.dispatch ? {dispatch: input.dispatch} : {}),
      ...(input.shard ? {shard: input.shard} : {}),
    });
  }

  // 判定一条申报；与判定失败重试共用 `brain.decide`，仅动作集不同。
  async triage(input: TriageInput): Promise<TriageVerdict> {
    const m = input.msg;
    const facts: string[] = [
      `本派单的原始任务：${String(input.action || "（未记录）").replace(/\s+/g, " ").slice(0, 700)}`,
      `工作进程申报的类型：${m.kind}（自报严重度 ${m.severity}，是否需要监工：${m.needs}）`,
      `工作进程的表述：${String(m.text || "").replace(/\s+/g, " ").slice(0, 900)}`,
    ];
    const evidence = String(m.evidence ?? "").trim() || String(input.evidence ?? "").trim();
    if (evidence) facts.push(`工作进程提供的证据：${evidence.replace(/\s+/g, " ").slice(0, 1400)}`);
    if (input.workspace && input.workspace.length) {
      facts.push("", "【工作区版本控制变动 · 系统采集】", ...input.workspace);
    }
    // 要求变更后按最新规则验收，不按初始 action 判定。
    const added = (input.addedReqs ?? []).map((x) => String(x).trim()).filter(Boolean);
    const words = (input.userWords ?? []).map((x) => String(x).trim()).filter(Boolean);
    const ledger = (input.directiveLedger ?? []).map((x) => String(x).trim()).filter(Boolean);
    if (added.length || words.length || ledger.length) {
      facts.push("【验收以本派单最新要求为准，逐条核对送达记录】");
      if (added.length) facts.push(`报告中记录的用户新增/更正要求：${added.join("；").slice(0, 900)}`);
      for (const w of words.slice(-6)) facts.push(`本派单收到的消息：${w.slice(0, 300)}`);
    }
    // 对账清单由系统按送达记录列全，不由工作进程决定。
    if (ledger.length) {
      facts.push(
        "",
        "【本派单送达过的要求，逐条核对：未给结论的按未完成处理】",
        ...ledger.map((x) => `  - ${x}`),
        "判定规则：出现“未给结论”，或结论写 not_mine 但内容明显属于本派单 -> 判 reject 退回并指明具体条目；",
        "结论为 done 但证据中无对应改动 -> 同样 reject。仅当每条均有可信结论时才 accept。",
      );
    }
    // 上报后进程不再领指令，这条标准只能随本次裁决交回，结论须与之一致。
    const pendingReply = String(input.pendingReply ?? "").trim();
    if (pendingReply) {
      facts.push(
        "",
        "【本派单上报等裁决期间，监工已给出标准；答复未能单独送达，随本次裁决一并交回】",
        `标准：${pendingReply.replace(/\s+/g, " ").slice(0, 300)}`,
        "按这条标准验收；结论与之相反时先说明为什么这条标准不成立。",
      );
    }
    facts.push(`当前状态：运行中 ${input.live}/${input.capacity} 个工作进程；同一分片已失败 ${input.failures} 次`);
    // 本派单验收判据由派单携带；未声明时仅保留通用规则，不另设门槛。
    const acceptance = String(input.acceptance ?? "").trim();
    if (acceptance) {
      facts.push(`本派单的验收判据：${acceptance.replace(/\s+/g, " ").slice(0, 700)}`);
      // 判据可能只写了材料交付，不能据此放行未达标的产出；质量目标以任务总目标与用户要求为准。
      facts.push(
        "判定同时对照任务总目标与用户要求：验收判据未覆盖用户明确提出的质量、效果目标时，以用户目标为准，不得仅凭材料已提交或工作进程的自评结论判定达标。",
      );
    }
    for (const r of input.recent.slice(-3)) facts.push(`最近一次失败：${r}`);
    // 两种“不合格”处置不同：可继续的打回后继续执行，无法实现的转用户决策。
    facts.push(
      "不合格分两种：报告不足但工作可继续（缺证据、仅完成表面工作、与新要求不符）-> reject，退回后同一派单继续执行；",
      "任务本身无法继续（缺权限或凭据、需求自相矛盾、外部依赖不可用、代价不可逆）-> escalate，派单转为等待用户决策。",
    );
    // 验收标准随判定下发，规则与 closeOut.ts 共用，使工作进程与调度层一致。
    facts.push("", ...JudgeCloseOutService.of().acceptanceFacts());

    const r = await BrainService.of().decide({
      root: input.root,
      question: "收到工作进程提交的申报，监工应如何处理？",
      facts,
      actions: [
        {name: "continue", desc: "无需干预：误报、已知问题、可自行解决"},
        {name: "nudge", desc: "方向或做法有偏差但无需重开：参数里写明纠正内容（二十字以内，超出部分会被截断）"},
        {
          name: "requeue",
          desc: "本派单做法不可行，应重开（要求本身不可行时选 escalate）",
        },
        {name: "pause_shard", desc: "继续执行代价更大（正在改动错误位置、扩大影响范围），先暂停该分片"},
        {
          name: "escalate",
          desc:
            "需人工裁决，任务无法继续：缺权限或凭据、需求自相矛盾、外部依赖不可用、代价不可逆。" +
            "派单转为等待用户决策，不再重派；同时用 QUESTION 写明要用户决定什么，用 OPTION 给出 2–4 条用户可执行的做法",
          askable: true,
        },
        {
          name: "accept",
          desc: "仅用于工作进程报告完成：证据足以结束（产出物与要求相符、核对结果一致）",
        },
        {
          name: "reject",
          desc: "仅用于工作进程报告完成：证据尚不充分但任务可继续（无可核对证据、仅完成表面工作、与最新要求不符）。退回后同一派单重新执行",
        },
      ],
      session: "capitalist-brain-triage",
      dispatchId: input.dispatchId ?? "",
      // 申报裁决的动作互斥，一轮只允许给出一个结论，避免多动作之间的理由与动作错配。
      singleAction: true,
      // continue 是本 lane 的“不干预、继续推进”动作，作为主动弃权与旧版 DO wait 惯性输出的归一目标。
      noopAction: "continue",
    });

    if (r.fallback) {
      const detail = String(r.error ?? "").replace(/\s+/g, " ").trim();
      return {
        decision: "continue",
        why: detail
          ? `自动判定不可用：${detail.slice(0, 160)}。流程继续。`
          : "自动判定不可用：模型未给出失败原因。流程继续。",
        fallback: true,
        error: String(r.error ?? "").slice(0, 400),
      };
    }
    const first = r.actions[0];
    if (!first) return {
      decision: "continue",
      why: "模型未给出动作",
      fallback: true,
      error: "模型有输出但无可执行的动作。"
    };
    const decision = first.name as TriageDecision;
    const say = decision === "nudge" || decision === "reject" ? String(first.arg ?? "").trim() : "";
    return {
      decision,
      why: TriageService.of().verdictWhyOf(first),
      ...(say ? {say: say.slice(0, 200)} : {}),
      // 转人工的问句与选项随结论一并带回：该派单刚完成判定，最清楚该问用户什么。
      ...(decision === "escalate" && first.ask ? {ask: first.ask} : {}),
    };
  }

  /** WHY 缺失时用 DO 正文 arg 兜底：accept 等无参动作常把理由直接写在 DO 行下方。 */
  private verdictWhyOf(action: BrainAction): string {
    const explicit = String(action.why ?? "").replace(/\s+/g, " ").trim();
    if (explicit) return explicit.slice(0, 240);
    const body = String(action.arg ?? "").replace(/\s+/g, " ").trim();
    return body.slice(0, 240) || "(模型未给出理由)";
  }

  // 判定一条用户答复该怎么落地。用户可能点的是当初提供的选项，也可能写了一段话，都可能是“当前事项不再执行”，
  // 也可能是“更换要求后继续执行”：归类只能由模型判定，代码只执行结论。
  // 模型不可用或无可用动作时 `outcome` 为 null，由调用方按兜底处理。
  async judgeAnswer(input: AnswerJudgementInput): Promise<AnswerVerdict> {
    const facts: string[] = [
      `监工当初问用户的：${input.question.replace(/\s+/g, " ").slice(0, 300)}`,
      `提问方式：${input.kind || "question"}`,
    ];
    if (input.options.length > 0) facts.push(`当时的选项：${input.options.map((x) => `「${x}」`).join("　")}`);
    facts.push(
      `用户的选择：${input.choice ? `「${input.choice}」` : "（未点选项）"}`,
      `用户的输入：${input.answer.replace(/\s+/g, " ").slice(0, 700)}`,
      `所属派单：${input.dispatch || "（全局问题，不属任何派单）"}；当前状态：${input.dispatchState || "（未知）"}；` +
        `是否仍有工作进程在运行：${input.workerAlive ? "是" : "否"}`,
      "",
      "【三种结论的含义】",
      "discard：用户不再要求执行当前事项 -> 结束该派单，不再重派；",
      "instruct：用户的答复是对该派单的补充或纠正，按答复执行即可继续 -> 作为要求送达工作进程继续执行；",
      "wait：答复过于笼统或另有指向，无法判断下一步动作 -> 再问用户一次，用 QUESTION 与 OPTION 问清缺少的信息，" +
        "提问需换角度，不要重复原问句。",
      "",
      "【硬约束】",
      "用户选择的是你当初提供的选项，结论必须与该选项含义一致；",
      "不得把选项原文当作下达至工作进程的新要求——否则工作进程会执行用户从未提出的事项。",
    );

    const r = await BrainService.of().decide({
      root: input.root,
      question: "用户回答了一个待裁决的问题，该答复如何处置？",
      facts,
      actions: [
        {name: "discard", desc: "用户不再要求执行当前事项：结束该派单，不再重派"},
        {name: "instruct", desc: "答复就是可执行的要求：作为要求送达工作进程继续执行"},
        {
          name: "wait",
          desc: "答复不足以决定下一步：同时用 QUESTION 写明还要问清什么，用 OPTION 提供 2–4 条可选答复",
          askable: true,
        },
      ],
      session: "capitalist-brain-answer",
      dispatchId: input.dispatch,
      timeoutMs: ANSWER_JUDGE_IDLE_MS,
      maxMs: ANSWER_JUDGE_MAX_MS,
      // wait 是本 lane 自带的“信息不足、再问一次”动作，作为弃权归一目标；问句与选项仍以模型当轮输出为准。
      noopAction: "wait",
    });

    if (r.fallback) {
      return {outcome: null, why: "", fallback: true, error: String(r.error ?? "")};
    }
    const first = r.actions[0];
    const outcome = AskAnswerRules.of().outcomeOf(String(first?.name ?? ""));
    if (!first || !outcome) return {outcome: null, why: "", fallback: true, error: "模型未给出可用结论"};
    return {
      outcome,
      why: String(first.why ?? "").slice(0, 240),
      ...(outcome === ANSWER_OUTCOME.wait && first.ask ? {ask: first.ask} : {}),
      fallback: false,
    };
  }
}

/**
 * 判定一条答复的输入。
 *
 * 与 {@link TriageService.judgeAnswer} 分开声明：调度层不读收件箱与派单记录，本结构只描述事实。
 */
export interface AnswerJudgementInput {
  root: string;
  question: string;
  kind: string;
  options: readonly string[];
  // 答复全文（选项与补充说明已合并）。
  answer: string;
  // 用户点的选项原文；未点选项时为空。
  choice: string;
  dispatch: string;
  dispatchState: string;
  workerAlive: boolean;
}

// 一条答复的处置结论。
export interface AnswerVerdict {
  // null 表示模型未产出可用结论，由调用方按兜底处理。
  outcome: AnswerOutcome | null;
  why: string;
  // `wait` 时再问的问句与选项，由模型给出。
  ask?: BrainAsk;
  fallback: boolean;
  error?: string;
}
