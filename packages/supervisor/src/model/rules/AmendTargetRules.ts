/**
 * 批量追加的目标解析：候选集、点名展开、状态过滤、`WHY` 子串核对、上限与顺序；纯函数，不读写磁盘。
 *  三条硬规则：目标只认显式清单（不将「未写目标」翻译成「全部未结束的派单」）；任一目标校验失败，整处均不写入；
 *  编号不存在、同号多张进行中、两种状态读法同时成立、依据无法对应，一律拒绝并说明原因。
 */

import {DirectiveRefRules} from "./DirectiveRefRules";
import {DirectivesModel} from "../dispatch/DirectivesModel";
import {DISPATCH_STATUS} from "../record/DispatchStatusModel";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";


// 进行中状态：与 `amend` 执行器同一规则（暂停中的派单仍是 `open`，算未结束）。
export const AMEND_LIVE_STATUS = [
  DISPATCH_STATUS.open,
  DISPATCH_STATUS.claimed,
  DISPATCH_STATUS.reported,
  DISPATCH_STATUS.review,
] as const;


// 终态：做完、人工关闭、失败。`canceled` / `superseded` 归档派单不参与。
export const AMEND_SETTLED_STATUS = [DISPATCH_STATUS.done, DISPATCH_STATUS.canceled, DISPATCH_STATUS.failed] as const;


// 本模块的阈值
export const AMEND_LIMITS = Object.freeze({
  // 单处目标上限。
  targetsPerUnit: 50,
  // 单条追加正文上限（与工作进程侧共用同一上限）。
  textChars: 4000,
  // 单条消息投递总数上限，由调用方跨处累计后传入。
  perMessage: 100,
});


// 一个派单里本模块需要的字段。记录行多余字段忽略。
export interface AmendDispatchRow {
  id: string;
  status?: string | null;
  shard?: string | null;
  lineage?: string | null;
  action?: string | null;
  title?: string | null;
  acceptance?: string | null;
  // 派单时写的分类词（`dispatch [分类] …`）。分类落在 `tags` 上，`shard` 只留给旧记录。
  tags?: readonly string[] | null;
}


// 一个任务号的候选（候选表一行）。同一任务号只出现一次。
export interface AmendCandidate {
  no: number;
  /**
   * 路由键：分片名，无分片时是派生链键（与 `laneKeyOf` 同规则）。
   *
   * 内部标识，只用于把追加投回同一条会话，**不是**给人看的分类，也不进任何指令参数。
   * 展示与筛选用 {@link label}。
   */
  lane: string;
  // 分类标签：派单时写的分类词。无分类的派单为空串，展示时整段省略。
  label: string;
  title: string;
  action: string;
  // 代表派单：进行中派单取派发序最大的一条，否则取终态派单中派发序最大的一条。
  id: string;
  status: string;
  shard: string;
  lineage: string;
  // 该任务号下全部进行中派单 id（派发序升序）。长度 > 1 即“同名多张进行中”，投递目标不唯一。
  liveIds: string[];
  liveStatuses: string[];
  // 终态派单 id（派发序最大的一条）；不存在时为空串。
  settledId: string;
  settledStatus: string;
  // `WHY` 依据的核对范围：标题、分类标签、正文、验收判据。
  haystack: string;
}


// 状态条件。无法识别的写法返回 `null`，由调用方按“状态不明”拒绝。
type AmendStatusCondition = "live" | "settled" | "all";


const STATUS_WORDS: Record<string, AmendStatusCondition> = {
  未结束: "live",
  进行中: "live",
  未完成: "live",
  还没做: "live",
  已结束: "settled",
  终态: "settled",
  已验收: "settled",
  已完成: "settled",
  全部: "all",
  "未结束+已结束": "all",
  "未结束、已结束": "all",
};


/**
 * 措辞词表：仅用于识别用户原话所属类别，不替用户下结论。判据是原话本身。
 * 模型写的 `SCOPE:` 能提示状态与范围，但不能单独决定“重开已结束的单”。
 * 未命中时按记录状态处理；状态不明时列出清单请用户确认，不猜测。
 */
const WORDING = {
  // 指向进行中：后面、接下来、还没做。
  live: ["后面", "接下来", "尚未", "还没", "进行中", "未结束", "继续做", "待验收", "在验收"],
  // 指向已结束：已验收、已完成、已关闭。
  settled: ["已结束", "已验收", "已完成", "已关闭", "终态", "做完的", "完成过的", "之前做完"],
  // 要求重新执行：重跑、重做、再来一遍。
  rerun: ["重跑", "重做", "重来", "再做一遍", "再跑一遍", "再来一遍", "重新执行", "重新拉起", "重新跑", "返工", "改一版", "也按这个改"],
  // 全量：所有、全部、每张。不收录单字“都”：该字在“成都”“首都”中也会出现。
  universal: ["所有", "全部", "每张", "每个", "每一张", "一整批", "整批", "统统", "全都", "都要"],
} as const;


// 一处追加的三种原话。用户原话是主判据，另两种是模型写的，只作辅助。
type Wording = {
  // 用户消息原文。
  user: string;
  // `SCOPE:` 行，模型对范围与状态的改写。
  scope: string;
  // 追加正文，模型复述要求时用。
  body: string;
};


// 一处追加的目标计划。
export interface AmendPlanTarget {
  no: number;
  // 目标派单 id：进行中派单，或重开后沿用原派单 id 的新派单（重开时据此定位）。
  id: string;
  status: string;
  lane: string;
  lineage: string;
  shard: string;
  // 该目标已结束，需要先开一个新派单再投递（仅当用户明确要求重新运行）。
  reopen: boolean;
}


export type AmendPlan =
  | { ok: true; targets: AmendPlanTarget[]; notes: string[] }
  | { ok: false; reasons: string[] };


// 一处追加的解析入参。
export interface AmendPlanInput {
  // 追加正文（不含 `#N` 目标前缀）。
  text: string;
  // `TARGETS:` 行的各项原话；未写该行时调用方不使用本模块。
  targets: readonly string[] | undefined;
  // `STATUS:` 行原话。
  status: string | undefined;
  // `SCOPE:` 行原话。
  scope: string | undefined;
  // `WHY:` 行原话。
  why: string | undefined;
  // 本次解析读到的候选集。
  candidates: readonly AmendCandidate[];
  // 用户原话（用于判定“重新运行”意图与状态措辞）。
  wording?: string;
  // 会话内当前任务号；>0 表示会话内对话，只允许追加当前派单。
  threadNo?: number;
  // 本条消息中已计入的投递数，用于总数上限。
  usedInMessage?: number;
}


/**
 * 将一处追加解析成按目标单逐条投递的计划。
 * 失败时逐条返回原因，调用方整处不写入；成功时 `targets` 已排好序，`reopen` 标出需要重开的项。
 */
// 一处追加的中间态：正文、目标清单、编号到候选的索引、用于判定措辞的三种原话。
type AmendDraft = {
  text: string;
  nos: number[];
  byNo: Map<number, AmendCandidate>;
  wording: Wording;
};


type AmendStatus = NonNullable<ReturnType<AmendTargetRules["parseAmendStatus"]>>;

export class AmendTargetRules {
  private static instance: AmendTargetRules | null = null;

  static of(): AmendTargetRules {
    return (AmendTargetRules.instance ??= new AmendTargetRules());
  }

  private taskNoOfDispatch(id: string): number {
    const m = /^(\d+)-(\d+)$/.exec(String(id ?? ""));
    return m ? Number(m[1]) : 0;
  }

  isLiveStatus(status: string | null | undefined): boolean {
    return (AMEND_LIVE_STATUS as readonly string[]).includes(String(status ?? ""));
  }

  isSettledStatus(status: string | null | undefined): boolean {
    return (AMEND_SETTLED_STATUS as readonly string[]).includes(String(status ?? ""));
  }

  // 派单标题：已写 `title` 时采用，否则取正文首句。与看板取法一致，不另造规则。
  private titleOf(row: AmendDispatchRow): string {
    const t = String(row.title ?? "").trim();
    if (t) return t;
    const body = String(row.action ?? "").replace(/\s+/g, " ").trim();
    const head = body.split(/[。；;\n]/)[0] ?? "";
    return head.slice(0, 40);
  }

  // 去空白，供 `WHY` 子串核对使用：句子里换行、空格与全角空格均不应影响命中。
  private tight(s: string): string {
    return String(s ?? "").replace(/\s+/g, "").replace(/\u3000/g, "");
  }

  /**
   * 由记录行构造候选集（每个任务号一条，按任务号升序）。
   *
   * 只取有进行中或终态派单的任务；`canceled` / `superseded` 归档派单与无派单行的任务不参与。
   */
  amendCandidatesOf(rows: readonly AmendDispatchRow[]): AmendCandidate[] {
    const grouped = new Map<number, AmendDispatchRow[]>();
    for (const row of rows) {
      const id = String(row?.id ?? "");
      const no = this.taskNoOfDispatch(id);
      if (no <= 0) continue;
      const list = grouped.get(no);
      if (list) list.push(row);
      else grouped.set(no, [row]);
    }
    const out: AmendCandidate[] = [];
    for (const [no, list] of grouped) {
      const sorted = [...list].sort((a, b) => IdFormatUtils.of().dispatchSeq(String(a.id)) - IdFormatUtils.of().dispatchSeq(String(b.id)));
      const live = sorted.filter((r) => this.isLiveStatus(r.status));
      const settled = sorted.filter((r) => this.isSettledStatus(r.status));
      if (live.length === 0 && settled.length === 0) continue;
      const pick = live[live.length - 1] ?? settled[settled.length - 1];
      if (!pick) continue;
      const lane = DirectiveRefRules.of().laneKeyOf({
        shard: pick.shard,
        lineage: String(pick.lineage ?? pick.id),
        id: String(pick.id),
      });
      const title = this.titleOf(pick);
      const action = String(pick.action ?? "");
      // 分类词优先取派单时写的标签；旧记录把分类记在 `shard` 上，读取时作为回退。
      const label = String(pick.tags?.[0] ?? pick.shard ?? "").trim();
      out.push({
        no,
        lane,
        label,
        title,
        action,
        id: String(pick.id),
        status: String(pick.status ?? ""),
        shard: String(pick.shard ?? ""),
        lineage: String(pick.lineage ?? pick.id),
        liveIds: live.map((r) => String(r.id)),
        liveStatuses: live.map((r) => String(r.status ?? "")),
        settledId: settled.length ? String(settled[settled.length - 1]!.id) : "",
        settledStatus: settled.length ? String(settled[settled.length - 1]!.status ?? "") : "",
        haystack: this.tight([title, label, action, String(pick.acceptance ?? "")].join("\n")),
      });
    }
    return out.sort((a, b) => a.no - b.no);
  }

  // 任务号显示串（两位补零，与界面一致）。
  noLabel(no: number): string {
    return `#${String(Math.trunc(no)).padStart(2, "0")}`;
  }

  // 目标清单归一：只认 `#N`，重复项按首次出现去重；`all` / 全部 / 通配留在 `invalid` 里。
  normalizeAmendTargets(raw: readonly string[] | undefined): { nos: number[]; invalid: string[] } {
    const nos: number[] = [];
    const invalid: string[] = [];
    const seen = new Set<number>();
    for (const tok of raw ?? []) {
      const t = String(tok ?? "").trim();
      if (!t) continue;
      const m = /^#\s*(\d{1,4})$/.exec(t);
      if (!m) {
        invalid.push(t);
        continue;
      }
      const no = Number(m[1]);
      if (seen.has(no)) continue;
      seen.add(no);
      nos.push(no);
    }
    return {nos, invalid};
  }

  parseAmendStatus(raw: string | undefined): AmendStatusCondition | null | undefined {
    const t = String(raw ?? "").trim();
    // `undefined` 表示未写这一行，由措辞与目标状态推断；`null` 表示已写但无法识别。
    if (!t) return undefined;
    return STATUS_WORDS[t] ?? null;
  }

  private hasAny(s: string, words: readonly string[]): boolean {
    const t = String(s ?? "");
    return words.some((w) => t.includes(w));
  }

  /**
   * 用户是否要求已结束的派单重新执行：以用户原话为准；原话未提及，再看追加正文中的复述。
   * `SCOPE:` 只描述范围，不参与判定——否则模型在范围里写一句“重新运行”就会让已结束的派单重开。
   */
  rerunWanted(w: Wording): boolean {
    const user = this.tight(w.user);
    if (this.hasAny(user, WORDING.rerun)) return true;
    if (user) return false;
    return this.hasAny(this.tight(w.body), WORDING.rerun);
  }

  /**
   * 范围原话中的“全量词”是否被具体名词收窄（「后面所有设计单」里的“设计单”）。
   *
   * 收窄后的范围需按标题 / 分类判断，那是监工的语义筛选，服务端只核 `WHY` 子串；
   * 因此仅在无任何收窄名词（纯「全部」「所有的单」）时才做“目标数 = 候选数”的漏项检查。
   */
  scopeIsUnnarrowedUniversal(scope: string): boolean {
    const t = this.tight(scope);
    if (!this.hasAny(t, WORDING.universal)) return false;
    let rest = t;
    for (const w of [...WORDING.universal, ...WORDING.live, ...WORDING.settled, "的", "单", "派单", "任务", "这批", "那些", "这些"]) {
      rest = rest.split(w).join("");
    }
    return rest === "";
  }

  /**
   * 本次追加是否按“整批全量”处理：原话提及全量即算；`SCOPE:` 写了收窄范围时按收窄范围处理。
   * 收窄后的范围需按标题 / 分类筛选，服务端只核清单条数；两个来源均未提及全量则不检查漏项。
   */
  private universalScope(w: Wording): boolean {
    const scope = this.tight(w.scope);
    if (scope && !this.scopeIsUnnarrowedUniversal(scope)) return false;
    return Boolean(scope) || this.hasAny(this.tight(w.user), WORDING.universal);
  }

  // `WHY` 按目标拆段：`#01 标题“…”；#02 …`。无法识别归属的段落归入 `orphan`。
  private whyByTarget(why: string | undefined): { byNo: Map<number, string>; orphan: string[] } {
    const byNo = new Map<number, string>();
    const orphan: string[] = [];
    for (const seg of String(why ?? "").split(/[;；\n]+/)) {
      const t = seg.trim();
      if (!t) continue;
      const m = /^#\s*(\d{1,4})\s*([\s\S]*)$/.exec(t);
      if (!m) {
        orphan.push(t);
        continue;
      }
      const no = Number(m[1]);
      const body = String(m[2] ?? "").trim();
      // 同一目标写了两段：合并核对，避免后一段覆盖前一段导致漏检。
      const prev = byNo.get(no);
      byNo.set(no, prev ? `${prev}；${body}` : body);
    }
    return {byNo, orphan};
  }

  // 依据里引用到的原文片段：取引号内内容；无引号时整段作为依据。
  private whyEvidence(body: string): string[] {
    const out: string[] = [];
    const re = /[“"「『`]([^”"」』`]+)[”"」』`]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) {
      const t = String(m[1] ?? "").trim();
      if (t) out.push(t);
    }
    if (out.length > 0) return out;
    const plain = body.trim();
    return plain ? [plain] : [];
  }

  private reject(reasons: string[]): AmendPlan {
    return {ok: false, reasons};
  }

  // 正文与目标清单：空、超长、非编号写法、单处/单消息超限、会话内跨单，均在这层拒绝。
  private draftOf(input: AmendPlanInput): AmendDraft | string[] {
    const text = String(input.text ?? "").trim();
    if (!text) return ["追加内容为空"];
    if (text.length > AMEND_LIMITS.textChars) {
      return [`追加内容 ${text.length} 字，超过单条上限 ${AMEND_LIMITS.textChars} 字`];
    }
    const {nos, invalid} = this.normalizeAmendTargets(input.targets);
    if (invalid.length > 0) {
      return [
        `TARGETS 只认编号清单（如 #01, #02），不接受 ${invalid.map((x) => `“${x}”`).join("、")}；` +
        "范围写法请先展开成编号清单",
      ];
    }
    if (nos.length === 0) {
      return ["批量追加缺少 TARGETS 清单：无清单不投递，也不按“全部未结束的派单”展开"];
    }
    if (nos.length > AMEND_LIMITS.targetsPerUnit) {
      return [`本次命中 ${nos.length} 张，超过单处上限 ${AMEND_LIMITS.targetsPerUnit} 张，请缩小范围`];
    }
    const used = Number(input.usedInMessage ?? 0);
    if (used + nos.length > AMEND_LIMITS.perMessage) {
      return [
        `本条消息投递已达 ${used} 条，再加 ${nos.length} 张会超过单消息上限 ${AMEND_LIMITS.perMessage} 张，请缩小范围`,
      ];
    }
    // 会话内只改当前派单：指向其他派单的批量在此拒绝，不跨会话改动。
    const threadNo = Number(input.threadNo ?? 0);
    if (threadNo > 0) {
      const outside = nos.filter((no) => no !== threadNo);
      if (outside.length > 0 || nos.length > 1) {
        return [
          `会话内追加只能改当前派单 ${this.noLabel(threadNo)}；${outside.map((no) => this.noLabel(no)).join("、")} 请到主对话按编号追加`,
        ];
      }
    }
    const byNo = new Map(input.candidates.map((c) => [c.no, c]));
    /*
     * 三种原话分开存：用户原话是主判据，`SCOPE:` 与正文是模型写的，只作辅助。
     * 拼成一段会将模型的自述混进“用户是否要求重新运行”的判断。
     */
    const wording: Wording = {
      user: String(input.wording ?? ""),
      scope: String(input.scope ?? ""),
      body: text,
    };
    return {text, nos, byNo, wording};
  }

  // 状态条件：已写就必须能识别（`undefined` 表示未写，数组表示无法识别，并附原因）。
  private statusConditionOf(input: AmendPlanInput): AmendStatus | undefined | string[] {
    const parsed = this.parseAmendStatus(input.status);
    if (parsed === null) {
      return [
        `状态条件“${String(input.status ?? "").trim()}”无法识别：只接受 未结束 / 进行中 / 已结束 / 终态 / 全部`,
      ];
    }
    return parsed;
  }

  // 按清单取候选：编号不存在、同号多张进行中均拒绝，不挑最新。
  private pickedOf(draft: AmendDraft): { picked: AmendCandidate[]; reasons: string[] } {
    const missing = draft.nos.filter((no) => !draft.byNo.has(no));
    if (missing.length > 0) {
      return {picked: [], reasons: missing.map((no) => `${this.noLabel(no)} 候选表中无该编号的派单`)};
    }
    const picked = draft.nos.map((no) => draft.byNo.get(no)!);
    // 同号多个进行中：投错目标会导致两个进程修改同一对象，列为歧义，不挑最新一条。
    const ambiguous = picked.filter((c) => c.liveIds.length > 1);
    if (ambiguous.length > 0) {
      return {
        picked: [],
        reasons: ambiguous.map(
          (c) =>
            `${this.noLabel(c.no)} 名下有 ${c.liveIds.length} 张进行中单（${c.liveIds.join("、")}），` +
            "无法确定投给哪个派单；请先结束其中一个",
        ),
      };
    }
    return {picked, reasons: []};
  }

  // 一段原话指向哪一组状态：只指向一组时给出，另一种情况返回空串。
  private statusHintOf(text: string): AmendStatus | "" {
    const t = this.tight(text);
    const live = this.hasAny(t, WORDING.live);
    const settled = this.hasAny(t, WORDING.settled);
    if (live === settled) return "";
    return live ? "live" : "settled";
  }

  /**
   * 状态条件未写时按措辞与命中项推断：先看用户原话，再看 `SCOPE:` 的改写。
   * 两种读法均成立或均不成立时不做默认，按状态分组列出清单供用户选择。
   */
  private resolveStatusOf(
    wording: Wording,
    picked: AmendCandidate[],
    parsed: AmendStatus | undefined,
  ): AmendStatus | string[] {
    if (parsed !== undefined) return parsed;
    const hint = this.statusHintOf(wording.user) || this.statusHintOf(wording.scope);
    if (hint) return hint;
    const livePick = picked.filter((c) => c.liveIds.length > 0);
    const settledPick = picked.filter((c) => !c.liveIds.length && c.settledId);
    if (livePick.length > 0 && settledPick.length > 0) {
      // §6-e：状态不明且两组均有，按状态分组列出清单，等待用户选择。
      return [
        `未写状态条件，且命中项分属两组：未结束 ${livePick.length} 张（${livePick.map((c) => this.noLabel(c.no)).join("、")}）；` +
        `已结束 ${settledPick.length} 张（${settledPick.map((c) => this.noLabel(c.no)).join("、")}）。要补哪些？`,
      ];
    }
    return livePick.length > 0 ? "live" : "settled";
  }

  // `WHY`：批量时每个目标均要有，且依据必须能在该任务的标题 / 分类标签 / 正文里原样找到。
  private whyReasonsOf(picked: AmendCandidate[], whyText: string | undefined): string[] {
    const why = this.whyByTarget(whyText);
    if (why.orphan.length > 0) return why.orphan.map((seg) => `WHY 中有句子未写目标编号：“${seg}”`);
    const reasons: string[] = [];
    for (const c of picked) {
      const body = why.byNo.get(c.no);
      if (!body) {
        reasons.push(`${this.noLabel(c.no)} 未给出可核对的命中依据（WHY）`);
        continue;
      }
      const evidence = this.whyEvidence(body);
      if (evidence.length === 0 || evidence.some((e) => !c.haystack.includes(this.tight(e)))) {
        reasons.push(`${this.noLabel(c.no)} 的命中依据在该任务的标题 / 分类标签 / 正文里无法找到：“${body}”`);
      }
    }
    return reasons;
  }

  // 全量词未收窄时检查漏项：目标数必须等于该状态条件下的候选数。
  private coverageReasonsOf(
    input: AmendPlanInput,
    nos: number[],
    status: AmendStatus,
    wording: Wording,
  ): string[] {
    if (!this.universalScope(wording)) return [];
    const want = input.candidates.filter((c) =>
      status === "live" ? c.liveIds.length > 0 : status === "settled" ? Boolean(c.settledId) : true,
    );
    const miss = want.filter((c) => !nos.includes(c.no));
    if (miss.length === 0) return [];
    // 全量词可能来自用户原话（SCOPE 未写），此时不再引用缺失的范围原话。
    const scope = this.tight(input.scope ?? "");
    const head = scope ? `范围“${scope}”覆盖全部` : "要求覆盖全部";
    return [`${head}，但清单遗漏了 ${miss.map((c) => this.noLabel(c.no)).join("、")}；未写入`];
  }

  // 投递目标的公共字段：编号、泳道、派生链、分片；单号与状态由进行中/终态分别补充。
  private shotOf(c: AmendCandidate): Pick<AmendPlanTarget, "no" | "lane" | "lineage" | "shard"> {
    return {no: c.no, lane: c.lane, lineage: c.lineage, shard: c.shard};
  }

  // 逐个确定投递目标：进行中派单取最新一条，终态派单仅在要求重新运行时重开。
  private buildTargetsOf(
    input: AmendPlanInput,
    picked: AmendCandidate[],
    wording: Wording,
    status: AmendStatus,
  ): AmendPlan {
    const targets: AmendPlanTarget[] = [];
    const notes: string[] = [];
    const rerun = this.rerunWanted(wording);
    const conflict: string[] = [];
    const settledOnly: string[] = [];
    for (const c of picked) {
      if (c.liveIds.length > 0) {
        if (status === "settled") {
          conflict.push(`${this.noLabel(c.no)} 在候选中是未结束派单，与状态条件“已结束”冲突`);
          continue;
        }
        if (status === "all" && c.settledId) notes.push(`${this.noLabel(c.no)} 已有进行中派单，只追加进行中派单`);
        targets.push({
          ...this.shotOf(c),
          id: c.liveIds[c.liveIds.length - 1]!,
          status: c.liveStatuses[c.liveStatuses.length - 1] ?? "",
          reopen: false
        });
        continue;
      }
      if (!c.settledId) {
        conflict.push(`${this.noLabel(c.no)} 无可投递的派单`);
        continue;
      }
      if (status === "live") {
        conflict.push(`${this.noLabel(c.no)} 已结束（${c.settledStatus}），与状态条件“未结束”冲突`);
        continue;
      }
      if (!rerun) {
        settledOnly.push(this.noLabel(c.no));
        continue;
      }
      targets.push({...this.shotOf(c), id: c.settledId, status: c.settledStatus, reopen: true});
    }
    if (conflict.length > 0) return this.reject(conflict);
    if (settledOnly.length > 0) {
      return this.reject(
        settledOnly.map((label) => `${label} 已结束，追加不会执行；需要重新执行时请重开该派单，或另建一个派单`),
      );
    }
    if (targets.length === 0) return this.reject(["按本次清单无可投递的派单；未写入"]);

    // 顺序：写了 SCOPE 的按任务号升序；纯点名保持书写顺序。
    if (String(input.scope ?? "").trim()) targets.sort((a, b) => a.no - b.no);

    return {ok: true, targets, notes};
  }

  /**
   * 将一处追加解析成按目标单逐条投递的计划。
   * 失败时逐条返回原因，调用方整处不写入；成功时 `targets` 已排好序，`reopen` 标出需要重开的项。
   */
  planAmend(input: AmendPlanInput): AmendPlan {
    const draft = this.draftOf(input);
    if (Array.isArray(draft)) return this.reject(draft);
    const parsed = this.statusConditionOf(input);
    if (Array.isArray(parsed)) return this.reject(parsed);
    const pick = this.pickedOf(draft);
    if (pick.reasons.length > 0) return this.reject(pick.reasons);
    const picked = pick.picked;
    const status = this.resolveStatusOf(draft.wording, picked, parsed);
    if (Array.isArray(status)) return this.reject(status);
    const whyReasons = this.whyReasonsOf(picked, input.why);
    if (whyReasons.length > 0) return this.reject(whyReasons);
    const coverReasons = this.coverageReasonsOf(input, draft.nos, status, draft.wording);
    if (coverReasons.length > 0) return this.reject(coverReasons);
    return this.buildTargetsOf(input, picked, draft.wording, status);
  }
}
