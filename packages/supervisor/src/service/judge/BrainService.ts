/**
 * 调度决策入口：代码提供事实与可选动作，模型选择动作。
 * 数值仅作为事实，不作为放弃或重试的判据。
 */

import {ChatAskService} from "../channel/ChatAskService";
import {HistoryBriefService} from "../context/HistoryBriefService";
import {BrainLaneService} from "./BrainLaneService";
import {SupervisorModelService} from "./SupervisorModelService";
import {ActivityService} from "../worker/ActivityService";
import {TaskStateModel} from "../../model/record/TaskStateModel";
import {LedgerModel} from "../../model/record/LedgerModel";

// 判定通道预算：流式输出下工具调用与思考事件都会持续重置空闲计时，空闲阈值可比一次性文本通道更宽容；
// 另设总时长上限，避免模型在一次判定内陷入反复只读核查（实测单会话数十次工具调用）而迟迟不产出动作。
const JUDGE_IDLE_TIMEOUT_MS = 180_000;
const JUDGE_MAX_MS = 6 * 60_000;

// 跨 lane 通用的显式弃权动作：模型按协议判断“证据不足、本轮不形成业务结论”时输出。
// 该动作不属于任何 lane 的业务动作，不要求在 actions 中声明；解析后统一归一到该 lane 的 noopAction 或保守兜底，
// 与通道不可用、输出无法解析的 fallback 区分开，避免把正常弃权误记为判定通道失败。
const ABSTAIN_ACTION = "abstain";

// 本次进程内判定调用序号，与 session 组合成进度条目的唯一键：同一 lane 可能并发判定，不能只用 lane 当键。
let judgeCallSeq = 0;


// 模型给出的问句与选项：需要用户裁决时随动作一并输出，由落地方原样登记，不在代码里另拟。
export interface BrainAsk {
  // 问句，`QUESTION` 行。
  question: string;
  // 可选项，逐条 `OPTION` 行；为空表示自由作答。
  options: string[];
}


// 可执行动作；name 必须由调用方在 actions 中声明。
export interface BrainAction {
  name: string;
  // 动作参数：派单内容、分片名或派单 id。
  arg: string;
  /**
   * 派单标题：写在动作下行的 `TITLE` 行，仅作用于紧邻的动作。
   *
   * 仅派单类动作需要；其余动作为空。标题不参与判定，未提供时由调用方回退。
   */
  title?: string;
  // 需要用户裁决时的问句与选项；仅在声明了 `askable` 的动作上收集。
  ask?: BrainAsk;
  // 模型给出的理由，用于记录事件。
  why: string;
}


// 解析中的一条动作：参数行与问句、选项按出现顺序收集，成品见 `actionOf`。
interface ActionDraft {
  name: string;
  lines: string[];
  title?: string;
  question?: string;
  options: string[];
  // 本条动作是否收集问句与选项。
  askable: boolean;
  // 紧邻本条动作的 WHY 行；每个动作各自持有，避免多动作共用一个理由。
  why: string;
}


export interface BrainResult {
  actions: BrainAction[];
  // 模型原始输出，用于排查。
  raw: string;
  // 通道不可用或解析失败时为 true；调用方不得执行动作。
  fallback: boolean;
  // fallback 原因，由调用方写入事件。
  error?: string;
  // 模型按协议主动弃权（证据不足、不形成业务结论）时为 true；与 fallback 互斥，落地可走保守等待，但不计为通道故障。
  abstained?: boolean;
  // 主动弃权时模型给出的理由（已截断），供调用方写入事件或兜底文案。
  abstainWhy?: string;
}


export interface DecideOptions {
  root: string;
  // 待判定事项，使用单句描述。
  question: string;
  // 由代码采集的事实，不包含结论。
  facts: string[];
  // 可选动作；模型只能选择其中声明的动作。
  actions: { name: string; desc: string; askable?: boolean }[];
  // 同类判断复用的会话 id。
  session: string;
  timeoutMs?: number;
  // 总时长上限（毫秒）；不传用判定通道默认预算，防止模型在单轮里反复核查、持续输出却不结束。
  maxMs?: number;
  // 关联派单 id：过程进度据此挂到对应工作进程气泡；全局判定（收尾复核等）留空，只显示在监工状态行。
  dispatchId?: string;
  // 推理强度，默认 high；较低推理强度可能退化为关键词匹配。
  effort?: string;
  // 单动作裁决：提示词要求本轮只输出一个 DO，decide 结果也只保留第一个动作（用于互斥结论场景）；底层解析器仍兼容多 DO 文本。
  singleAction?: boolean;
  // 本 lane 的“等待 / 不推进”动作名，必须包含在 actions 中（如申报裁决 continue、失败级联 hold、答复裁决 wait）。
  // 用于按 lane 动态渲染“无须动作”的范例，并把通用弃权 DO abstain 归一到该动作，沿用各 lane 既有落地分支。
  noopAction?: string;
  // 本次可选动作中是否有参数直接作为工作进程任务说明的项（收尾补派 gap、失败换做法 respawn）。
  // 只有这类通道注入【任务说明规范】；验收、提问等没有派单动作的通道不注入派单格式要求。
  taskBrief?: boolean;
}

export class BrainService {
  private static instance: BrainService | null = null;

  static of(): BrainService {
    return (BrainService.instance ??= new BrainService());
  }

  /**
   * 首轮发送完整规范，后续轮次仅发送事实；会话换代时重发规范。
   * 每轮事实自包含，不依赖会话前文。
   */
  private buildPrompt(opts: DecideOptions, first: boolean, carry: string[]): string {
    // 多动作格式在示例后用“无参数动作示例”引出第二个 DO 骨架；单动作格式在下方单独组装，避免并列多个 DO 示范。
    const whyRule = "WHY 是每个动作的必填行：即使该动作没有参数和 TITLE，也要在 DO 行之后另起一行写 WHY，不得把理由直接写成没有 WHY 标记的正文行。无参数动作示例：";
    return [
      "你是 capitalist 的调度层。根据事实，从可用动作中选择下一步。",
      ...BrainService.of().goalLines(opts.root),
      "",
      "【待判定事项】",
      opts.question,
      "",
      "【事实】",
      ...opts.facts.map((f) => `- ${f}`),
      ...(carry.length
        ? [
          "",
          "【上一代结论摘要】",
          "仅供参考；必须依据本轮事实重新判定。",
          ...carry,
        ]
        : []),
      "",
      "【可用动作】",
      ...opts.actions.map((a) => `  ${a.name} — ${a.desc}`),
      ...(first
        ? [
          "",
          "【判定要求】",
          opts.taskBrief
            ? "以下为当前生效的判定要求与任务说明规范；会话历史中如保留旧版规则，以本轮内容为准。"
            : "以下为当前生效的判定要求；会话历史中如保留旧版规则，以本轮内容为准。",
          "1. 以完整事实为依据，不根据日志末行单独下结论。",
          "2. 区分暂时未成功与客观不可行：前者可调整条件重试，后者重试无效。",
          "3. 已送达的用户要求优先于规则和统计，不得以数据推翻明确要求。",
          ...BrainService.of().abstainRuleLines(opts),
          "5. 依据所给事实与系统记录判定。不要为核实事实反复执行大量只读命令；确需核查时只做少量、快速的必要检查。验收涉及质量、效果等判断时，须核对产出物本身，或要求工作进程提供可独立复核的证据，不得仅凭其单方陈述下结论。取得关键信息后立即输出 DO 动作，避免长时间停留在工具核查中。",
          "6. 先判断事项归属再选动作：属于已有派单的重试、修复或补充，且可用动作中有对应项时，优先选该动作，不盲目新建；确属独立新事项时才派发新单。",
          "7. 会话按任务号隔离并由系统自动续接，不同任务不共享；占用过高、闲置过久或会话失效时自动换代。不要在动作参数中指定会话，也不要要求跨任务沿用旧对话。",
          ...(opts.taskBrief ? ["", ...BrainService.of().taskBriefLines()] : []),
        ]
        : ["", opts.taskBrief ? "判定要求及任务说明规范沿用本会话首轮内容。" : "判定要求沿用本会话首轮内容。"]),
      "",
      ...(opts.singleAction
        ? [
          "【输出格式：本轮只输出一个 DO 动作块；参数可续写多行，最后一行给出 WHY；不要并列输出多个 DO】",
          "下面只是格式示范，按本轮结论选择其中一种情形，实际只输出一个 DO 块：",
          "  DO <动作名> <参数首行；无参数时本行只写 DO 与动作名>",
          "  <参数续行（清单、判据、边界），可多行；无参数时省略本行>",
          "  TITLE <标题；没有标题时省略本行>",
          "  WHY <选择该动作的具体理由，必填，单独成行并带 WHY 标记>",
          "WHY 不得写成没有标记的正文行；即使没有参数和 TITLE，也要在 DO 行之后另起一行写 WHY。",
          ...(opts.actions.some((a) => a.askable) ? BrainService.of().askPromptLines() : []),
          ...BrainService.of().abstainFormatLines(opts, true),
        ]
        : [
          "【输出格式：每个动作以 DO 行开头，参数可续写多行，最后一行给出理由】",
          "  DO <动作名> <参数首行>",
          "  <参数续行（清单、判据、边界），可多行>",
          "  TITLE <标题>",
          "  WHY <一句话>",
          whyRule,
          "  DO <动作名>",
          "  WHY <选择该动作的具体理由>",
          ...(opts.actions.some((a) => a.askable) ? BrainService.of().askPromptLines() : []),
          ...BrainService.of().abstainFormatLines(opts, false),
        ]),
    ].join("\n");
  }

  // 取本 lane 声明且确实在动作列表中的等待动作；未声明或声明了不存在的动作名时返回空串，退化为通用弃权出口。
  private noopActionOf(opts: DecideOptions): string {
    const name = String(opts.noopAction ?? "").trim();
    return name && opts.actions.some((a) => a.name === name) ? name : "";
  }

  // 判定要求第 4 条：按 lane 是否存在等待动作动态生成，避免在没有 wait 的 lane 固定写 DO wait，诱导模型输出非法动作名。
  private abstainRuleLines(opts: DecideOptions): string[] {
    const noop = BrainService.of().noopActionOf(opts);
    if (noop) {
      return [
        `4. 证据不足或无法确定时不要猜测，也不要输出未列出的动作名：本 lane 用 DO ${noop} 表示暂不推进，按该动作的既有含义落地；`,
        `   若要明确表达“无法形成结论”，可输出 DO ${ABSTAIN_ACTION} 并在 WHY 写明缺少的证据，系统同样按 ${noop} 处理。`,
      ];
    }
    return [
      `4. 证据不足或无法确定时不要猜测，也不要输出未列出的动作名（例如 wait）：输出 DO ${ABSTAIN_ACTION}，并在 WHY 写明缺少什么证据；`,
      "   系统按本 lane 的保守兜底处理。这是模型按协议主动弃权，属于正常结论，不是判定通道故障。",
    ];
  }

  // 任务说明规范：只注入参数会直接作为工作进程任务说明的通道（收尾补派 gap、失败换做法 respawn）。
  // 验收、提问等通道没有派单动作，注入此类格式与路线要求只会干扰判定。
  private taskBriefLines(): string[] {
    return [
      "【任务说明规范】以下要求适用于参数直接作为工作进程任务说明的动作（如补派、换做法）：",
      "  - 先阅读并充分理解用户提供的材料（skill、任务描述及相关上下文）和任务意图；无法理解时先向用户提问或弃权，不得转发未理解的原文。",
      "  - 派单前逐项提取用户给出的约束（输入材料、预算、硬件、禁止事项、质量标准与参照对象），写入参数或验收判据；关键约束缺失且无法从记录确认时，先提问或弃权，不得自行假设。",
      "  - 验收判据须可独立复核，并覆盖用户的真实目标：涉及质量、效果或性能时，写明达标条件（参照对象、量化指标或必须通过的检查）。不得以“报告中写明自评结论”“产出文件存在”“生成流程可重复执行”作为质量达标的判据。",
      "  - 参数必须自包含：任务对象、现状、目标、修改边界与验收判据。引用其他派单的产出或已有文件时，写明可读取的位置与需读取的部分；不得使用“如上所述”“继续上一派单”等跨上下文指代。",
      "  - 参数仅描述本派单任务，明确任务内容、作用对象和完成判据；先后顺序及依赖关系由调度层处理，不写入任务正文。",
      "  - 不得在任务正文中授权工作进程自行选择方案路线（如“可自行收集并选用方案”）。",
      "  - 并列事项逐条换行并编号（1. 2. 3. 或 ① ② ③）；条目内不拆行，结构化数据、路径与命令不得跨行，段落之间空一行。",
      "  - 参数从 DO 行开始续写，到 TITLE 行为止，中间各行均属于参数；清单、完成判据与修改边界均写在本段内，不得留到 TITLE 之后。",
      "  - 按用户当前使用的语言撰写任务说明，并在末尾注明：思考、回复及产出文案均使用该语言，代码、专有名词与既有标识符除外。",
      "  - 派单标题写在参数下一行的 TITLE 行：写明内容与作用对象，不超过 30 字；不以“任务”“任务对象”开头，不复述路径。",
    ];
  }

  // 输出格式段末尾的“无须动作”范例：该段每轮都发送，必须自包含，并使用本 lane 真实存在的动作名。
  private abstainFormatLines(opts: DecideOptions, single: boolean): string[] {
    const head = single
      ? "无须执行动作时，只输出下面这一个动作块："
      : "无须执行动作时，仅输出：";
    const noop = BrainService.of().noopActionOf(opts);
    if (noop) {
      return [
        head,
        `  DO ${noop}`,
        "  WHY <一句话说明为何暂不动作>",
        `若只是证据不足、无法形成结论，也可输出 DO ${ABSTAIN_ACTION} 加一行 WHY，系统按 ${noop} 处理。`,
      ];
    }
    return [
      head,
      `  DO ${ABSTAIN_ACTION}`,
      "  WHY <一句话说明缺少的证据或无法判定的原因>",
    ];
  }

  // 从原始输出提取第一条 WHY 文本，供旧版 DO wait 惯性输出复用其理由。
  private whyOfRaw(raw: string): string {
    const m = /^\s*WHY[:：]?\s*(.+)$/im.exec(String(raw ?? ""));
    return String(m?.[1] ?? "").replace(/\s+/g, " ").trim().slice(0, 240);
  }

  // 构造主动弃权结果：lane 声明等待动作时归一为该动作，沿用既有落地分支（continue/hold/wait 等），
  // 并用 abstained 与普通裁决区分；未声明等待动作时返回空动作，由调用方走本 lane 的保守兜底。
  private abstainResult(
    opts: DecideOptions,
    allowed: readonly string[],
    input: {why: string; raw: string; source: "abstain" | "legacy_wait"},
  ): BrainResult {
    const {why, raw, source} = input;
    const abstainWhy = String(why ?? "").trim() || "证据不足，调度层本轮不形成结论";
    const noop = BrainService.of().noopActionOf(opts);
    const result: BrainResult =
      noop && allowed.includes(noop)
        ? {
            actions: [{name: noop, arg: "", why: abstainWhy}],
            raw,
            fallback: false,
            abstained: true,
            abstainWhy,
          }
        : {actions: [], raw, fallback: false, abstained: true, abstainWhy};
    // 统一弃权事件：各 lane 的主动弃权都在此留痕，与通道/解析失败的 fallback 分开，便于统计失败率与事后排查。
    LedgerModel.of().recordEvent(opts.root, "brain_abstain", {
      lane: opts.session,
      ...(opts.dispatchId ? {dispatch: opts.dispatchId} : {}),
      ...(noop ? {noop} : {}),
      source,
      why: abstainWhy.slice(0, 200),
    });
    return result;
  }

  // 任务总目标每轮恒定注入：各判定 lane 的事实只覆盖当前事项，总目标是所有裁决共用的全局锚点，
  // 不依赖会话历史与换代折叠摘要，避免换代后偏离创建任务根时的目标；空目标不渲染，超长截断。
  private goalLines(root: string): string[] {
    const goal = String(TaskStateModel.of().load(root)?.target ?? "").trim();
    if (!goal) return [];
    const body = goal.length > 2000 ? `${goal.slice(0, 2000)}…（总目标超长，已截断）` : goal;
    return [
      "",
      "【任务总目标】任务根创建时由用户确定，会话换代后保持不变；裁决、重试与派单都围绕它：",
      body,
    ];
  }

  // 需要用户裁决时的输出约定：问句与选项都由模型产出，代码不预设任何选项。
  private askPromptLines(): string[] {
    return [
      "",
      "【需要用户裁决时：写在动作参数之后、TITLE 之前】",
      "  QUESTION <问清用户要决定什么，一句话，60 字以内>",
      "  OPTION <一个可选项，用户视角的做法，20 字以内；提供 2–4 条，互斥且可直接执行>",
      "  问句与选项都从用户视角写，不出现派单编号、文件路径与内部判据；",
      "  列不出有意义的选项时只写 QUESTION、不写 OPTION，界面按自由作答。",
    ];
  }

  /**
   * 解析模型输出，仅接受已声明的动作名。
   *
   * 一个动作的参数从 `DO` 行开始，可续写多行，直到 `TITLE`、`WHY` 或下一个 `DO` 行为止；
   * `TITLE` 与 `WHY` 之后的行不再属于本动作。派单说明通常含编号清单、完成判据与修改边界，
   * 仅取 `DO` 行会把整段正文截成一句导语（“把下列 N 处…只改这些文字”）。
   *
   * 每条 `WHY` 只归属该 WHY 前面最近的一个已接受动作（通常写在该动作的 `TITLE` 之后）；
   * 顶层 `why` 取第一个动作的理由，与各调用方实际取用的 `actions[0]` 保持一致。
   *
   * `askable` 里声明的动作额外收集 `QUESTION` / `OPTION` 行，供需要用户裁决的结论带上问句与选项。
   */
  parseActions(
    raw: string,
    allowed: readonly string[],
    askable: readonly string[] = [],
  ): { actions: BrainAction[]; why: string } | null {
    const text = String(raw ?? "");
    const drafts: ActionDraft[] = [];
    /*
     * current 是仍在收集参数的动作，遇到 TITLE/WHY 或下一个 DO 后置空；
     * last 是最近一个被接受的动作，TITLE 与 WHY 写在参数之后，需要靠 last 找回归属。
     * 遇到未声明的 DO 时同时清空 last，避免被拒动作后面的 WHY 错挂到上一个合法动作。
     */
    let current: ActionDraft | null = null;
    let last: ActionDraft | null = null;
    for (const line of text.split(/\r?\n/)) {
      const dm = /^\s*DO\s+([a-z_]+)\s*(.*)$/i.exec(line);
      if (dm) {
        const name = String(dm[1]).toLowerCase();
        if (allowed.includes(name)) {
          current = {
            name,
            lines: [String(dm[2] ?? "")],
            options: [],
            askable: askable.includes(name),
            why: "",
          };
          drafts.push(current);
          last = current;
        } else {
          // 未声明动作的续行整体丢弃，并切断与上一个合法动作的归属，其后的 WHY 不回挂。
          current = null;
          last = null;
        }
        continue;
      }
      if (current?.askable && BrainService.of().takeAskLine(current, line)) continue;
      // 标题仅给予紧邻的上一条动作，并结束本动作的参数；
      const tm = /^\s*TITLE[:：]?\s*(.+)$/i.exec(line);
      if (tm) {
        const title = String(tm[1]).trim().slice(0, 80);
        if (current && title && !current.title) current.title = title;
        current = null;
        continue;
      }
      // WHY 归属紧邻的上一条动作：WHY 通常写在 TITLE 之后，此时 current 已置空，用 last 找回该动作。
      const wm = /^\s*WHY[:：]?\s*(.+)$/i.exec(line);
      if (wm) {
        const why = String(wm[1]).trim().slice(0, 240);
        const target = current ?? last;
        if (target) target.why = why;
        current = null;
        continue;
      }
      if (!current) continue;
      current.lines.push(line);
    }
    if (drafts.length === 0) return null;
    // 每个动作携带各自的 WHY；顶层 why 与调用方取用的第一个动作对齐。
    const actions: BrainAction[] = drafts.map((d) => ({...BrainService.of().actionOf(d), why: d.why}));
    return {actions, why: actions[0]?.why ?? ""};
  }

  /**
   * 收集一行问句或选项。
   *
   * @returns 本行属于问句或选项时为 true，调用方不再把该行并入动作参数。
   */
  private takeAskLine(draft: ActionDraft, line: string): boolean {
    const qm = /^\s*QUESTION[:：]?\s*(.+)$/i.exec(line);
    if (qm) {
      const question = String(qm[1]).trim();
      if (question && !draft.question) draft.question = question.slice(0, 200);
      return true;
    }
    const om = /^\s*OPTION[:：]?\s*(.+)$/i.exec(line);
    if (!om) return false;
    const option = String(om[1]).trim();
    if (option) draft.options.push(option.slice(0, 60));
    return true;
  }

  // 一条动作的成品：问句与选项去重后最多四条；有选项而无问句时用参数首行顶替，选项不脱离问句单独存在。
  private actionOf(draft: ActionDraft): Omit<BrainAction, "why"> {
    const arg = draft.lines.join("\n").trim();
    const options = [...new Set(draft.options)].slice(0, 4);
    const question = draft.question ?? (options.length > 0 ? (arg.split(/\r?\n/)[0] ?? "").trim() : "");
    const ask: BrainAsk | undefined = question ? {question, options} : undefined;
    return {
      name: draft.name,
      arg,
      ...(draft.title ? {title: draft.title} : {}),
      ...(ask ? {ask} : {}),
    };
  }

  /**
   * 调度层首轮的继承段：折叠摘要优先，剩余预算分配给最近判定结论。
   *
   * 合计不超过 `budget`（默认 800 字），仅读本 lane 与事件尾部。
   */
  carryLines(root: string, session: string, budget = 800): string[] {
    const cap = Math.max(0, Math.floor(Number(budget) || 0));
    const hist = HistoryBriefService.of().brainHistoryCarry(root, session, cap);
    const out = [...hist];
    let used = hist.reduce((n, line) => n + line.length + 1, 0);
    for (const v of BrainLaneService.of().recentVerdicts(root, 6)) {
      if (used + v.length + 1 > cap) break;
      out.push(v);
      used += v.length + 1;
    }
    return out;
  }

  // 调用方负责采集事实；本函数仅调用模型并解析输出。
  async decide(opts: DecideOptions): Promise<BrainResult> {
    const allowed = opts.actions.map((a) => a.name);
    const askable = opts.actions.filter((a) => a.askable).map((a) => a.name);
    // 会话 id 可带代数；达到阈值后换代并记录事件，详见 brainLane.ts。
    const lane = BrainLaneService.of().brainSessionOf(opts.root, opts.session);
    // 仅真正换代的首轮附带上一代结论摘要；同代规范版本升级重发首轮规范时不附带。
    const carry = lane.rotated ? BrainService.of().carryLines(opts.root, opts.session) : [];

    // 过程进度：流式增量实时落到 runtime，看板与工作进程气泡据此显示“还在工作”；结束必清理。
    judgeCallSeq += 1;
    const progressKey = `${opts.session}:${process.pid}:${judgeCallSeq}`;
    ActivityService.of().beginJudge(opts.root, {
      key: progressKey,
      lane: opts.session,
      ...(opts.dispatchId ? {dispatch: opts.dispatchId} : {}),
    });

    try {
      const r = await ChatAskService.of().askModelStream({
        prompt: BrainService.of().buildPrompt(opts, lane.fresh, carry),
        sessionId: lane.id,
        cwd: opts.root,
        // 空闲超时：连续无任何 stdout/stderr（含工具事件）才判死，有输出即重置；总时长由 maxMs 兜底。
        timeoutMs: opts.timeoutMs ?? JUDGE_IDLE_TIMEOUT_MS,
        maxMs: opts.maxMs ?? JUDGE_MAX_MS,
        effort: opts.effort ?? "high",
        // 使用监工配置的模型（--capitalist-model），保持判定规则一致。
        model: SupervisorModelService.of().supervisorModelOf(opts.root),
        onDelta: (d) => ActivityService.of().noteJudge(opts.root, progressKey, d),
      });
      if (!r.ok) {
        // 调用失败时，r.text 保存失败原因。
        return {actions: [], raw: r.text ?? "", fallback: true, error: r.text || "模型调用失败，未给出原因"};
      }
      return BrainService.of().parseDecisionResult(opts, allowed, askable, r.text);
    } finally {
      ActivityService.of().endJudge(opts.root, progressKey);
    }
  }

  // 解析一次成功的模型输出并归类：正常动作、主动弃权（abstain 或旧版 DO wait 惯性）、无法解析的 fallback。
  private parseDecisionResult(
    opts: DecideOptions,
    allowed: readonly string[],
    askable: readonly string[],
    text: string,
  ): BrainResult {
    // abstain 是跨 lane 保留弃权动作，不要求 lane 声明，解析时临时加入白名单；业务动作仍以 allowed 为准。
    const parseAllowed = [...new Set([...allowed, ABSTAIN_ACTION])];
    const parsed = BrainService.of().parseActions(text, parseAllowed, askable);
    if (!parsed) {
      // 旧提示词长期把 DO wait 作为通用弃权范例；没有 wait 动作的 lane 仍可能沿用该惯性输出 DO wait，
      // 这类“有 DO 行但动作名不被本 lane 接受”的输出按主动弃权归一，避免误记为解析/通道失败。
      if (/^\s*DO\s+wait\b/im.test(String(text ?? ""))) {
        return BrainService.of().abstainResult(opts, allowed, {
          why: BrainService.of().whyOfRaw(text),
          raw: text,
          source: "legacy_wait",
        });
      }
      // 输出不符合 DO <动作> 格式时，保留原文供排查。
      return {actions: [], raw: text, fallback: true, error: "模型未给出可执行的动作。"};
    }
    const abstainAct = parsed.actions.find((a) => a.name === ABSTAIN_ACTION);
    // 互斥裁决只保留第一个实质动作：模型未遵守单动作提示词时不带出多个并列结论，弃权动作不占业务名额。
    let actions = parsed.actions.filter((a) => a.name !== ABSTAIN_ACTION);
    if (opts.singleAction) actions = actions.slice(0, 1);
    if (actions.length > 0) return {actions, raw: text, fallback: false};
    // 没有实质业务动作：显式 abstain 按主动弃权处理（归一到 lane 等待动作或返回 abstained 空结果）。
    if (abstainAct) {
      return BrainService.of().abstainResult(opts, allowed, {
        why: String(abstainAct.why ?? ""),
        raw: text,
        source: "abstain",
      });
    }
    return {actions: [], raw: text, fallback: true, error: "模型未给出可执行的动作。"};
  }
}
