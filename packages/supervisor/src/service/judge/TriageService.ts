/**
 * 监工判定层：按申报与证据产出 `TriageVerdict`，动作由 `TickService` 执行。
 *
 * 判定覆盖卡点、方向、红线、质量与报告审查；模型通道不可用或输出无法解析时返回 `continue`，并在 `why` 写明原因。
 */

import {MQ_NEEDS, MQ_SEVERITY, type MqMessage, type MqSeverity} from "../../model/dispatch/MqModel";
import {BrainService} from "./BrainService";
import {JudgeCloseOutService} from "./JudgeCloseOutService";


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
  // 本派单的原始任务（派单 action），供判断偏航。
  action: string;
  // 同一分片/同一派单最近的失败次数。
  failures: number;
  // 当前运行的进程数 / 并行度上限。
  live: number;
  capacity: number;
  // 本派单的验收判据（随派单下发），判定层据此判断报告是否足以结束；空串表示未声明，按通用规则审查。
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

export class TriageService {
  private static instance: TriageService | null = null;

  static of(): TriageService {
    return (TriageService.instance ??= new TriageService());
  }

  // 解析模型输出；关键字段缺失时返回 null，由调用方回退。
  parseVerdict(raw: string): TriageVerdict | null {
    const text = String(raw ?? "");
    const dm = /DECISION:\s*([a-z_]+)/i.exec(text);
    if (!dm) return null;
    const decision = String(dm[1]).toLowerCase() as TriageDecision;
    const allowed: TriageDecision[] = ["continue", "nudge", "requeue", "pause_shard", "escalate", "accept", "reject"];
    if (!allowed.includes(decision)) return null;
    const why = (/WHY:\s*(.+)/i.exec(text)?.[1] ?? "").trim().slice(0, 200);
    const sayRaw = (/SAY:\s*(.+)/i.exec(text)?.[1] ?? "").trim();
    const say = sayRaw && sayRaw !== "—" && sayRaw !== "-" ? sayRaw.slice(0, 200) : "";
    const sevM = /SEVERITY:\s*(info|warn|critical)/i.exec(text);
    return {
      decision,
      why: why || "(模型未给出理由)",
      ...(say ? {say} : {}),
      ...(sevM ? {severity: String(sevM[1]).toLowerCase() as MqSeverity} : {}),
    };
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
    if (acceptance) facts.push(`本派单的验收判据：${acceptance.replace(/\s+/g, " ").slice(0, 700)}`);
    for (const r of input.recent.slice(-3)) facts.push(`最近一次失败：${r}`);
    // 两种“不合格”处置不同：可继续的打回后继续执行，无法实现的转用户决策。
    facts.push(
      "不合格分两种：报告不足但工作可继续（缺证据、仅完成表面工作、与新要求不符）-> reject，退回后同一派单继续执行；",
      "任务本身无法继续（缺权限或凭据、需求自相矛盾、外部依赖不可用、代价不可逆）-> escalate，派单转为等待用户决策。",
    );
    // 验收标准随判定下发，规则与 closeOut.ts 共用，使工作进程与判定层一致。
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
          desc: "需人工裁决，任务无法继续：缺权限或凭据、需求自相矛盾、外部依赖不可用、代价不可逆。派单转为等待用户决策，不再重派",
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
      why: String(first.why ?? "").slice(0, 240) || "(模型未给出理由)",
      ...(say ? {say: say.slice(0, 200)} : {}),
    };
  }

}
