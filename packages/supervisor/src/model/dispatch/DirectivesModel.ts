/** 插话队列（`.capitalist/ledger/direct.jsonl`）的类型与匹配规则：`directiveMatches` 判定插话的归属派单，
 *  `spliceDirectives` 将已领取的插话拼入派单正文。本模块只做读取与纯变换；追加、领取、丢弃、写结论四条须加锁改记录，
 *  由 `DirectivesService` 负责。 */

import {DirectiveRefRules} from "../rules/DirectiveRefRules";
import {AttachmentsRules} from "../rules/AttachmentsRules";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {ledger as ledgerLoc} from "../record/PathLayoutModel";


export interface Directive {
  at: string;
  at_ts: number;
  type: "direct";
  // 插话自身的消息编号（监工来源携带，方向 `S`）。`msg_id` 是触发该插话的用户消息编号，两者不可互换。
  id?: string;
  /**
   * 在 `direct.jsonl` 中的行号（从 1 开始）。
   *
   * 对外一律用 `@行号` 指代一条插话：消息号既长又无法口头复述，工作进程在派单正文中
   * 抄录消息号时容易出现编号不一致。行号在文件中稳定（只追加不重排），
   * 注入正文与回报解析据此对应同一条记录。
   */
  no?: number;
  // 发起该插话的进程（进程号 `2-P1`）。
  thread?: string;
  /**
   * 发起该插话的会话（分片名，无分片时为 `x` 加派生链尾号，见 {@link laneKeyOf}）。
   *
   * 会话的生命周期长于派单：同一会话重派产生的进程与派单仍可识别该插话。用户在会话中
   * 追加的内容归属该会话，不因进程更换而失效。
   */
  lane?: string;
  // 目标分片。空值表示下一次任意派单
  shard?: string | null;
  // 目标派生链（派单链的链首派单 id）。
  lineage?: string;
  // 目标派单或进程（派单号 `2-2` 或进程号 `2-P1`）。
  target?: string;
  text: string;
  via?: "user" | "capitalist";
  /**
   * 收件人：`worker` 表示监工发给工作进程的调度指令，包括卡点指导、方向纠正与权限通知。
   *
   * 正文面向进程，不直接展示给用户，界面改写为转述语气。默认为 `user`。
   * 旧记录无该字段，按用户发言处理，行为不变。
   */
  audience?: "user" | "worker";
  /**
   * 监工通知的来源标记（如 `guard` 权限裁决）。此类记录属于发往工作进程的执行通知，不属于待落实要求，
   * 不纳入收工闸与验收对账。
   */
  notice?: string;
  /**
   * 当前插话的执行动作（`amend`、`instruct` 等），与监工指令卡上的 `action` 同一套名字。
   *
   * 只有调度层写的记录才有该字段：界面据此在气泡上标出动作类型，不必从正文反推。
   * 早期记录没有该字段，读取时按批次回查监工指令卡。
   */
  action?: string;
  /**
   * 插话自带的附件路径（由逐行 `[附件]` 解析得到）。
   *
   * 保存时即固定归属：看板读消息时按本记录的 atts 展示附件，
   * 不从正文推断，也不引用上一条消息或全局暂存。
   */
  atts?: string[];
  /** 随该插话下发的技能名：正文只存原文，界面按名单出标签，投递时再按名补路径；缺失表示未选技能。 */
  skills?: string[];
  /**
   * 该插话来源的用户消息（消息编号 `2-U2W-<毫秒>`）。
   *
   * 附件归属据此回查：创建派单时按该标识从 `supervisor_chat_ask` 事件读取消息自身的 `atts`，
   * 不从 action 正文重新解析。旧记录无该字段，读取方按仅依据正文的方式兼容。
   */
  msg_id?: string;
  /**
   * 被引消息的标识（消息编号，与界面 `#编号` 一致）。
   *
   * 只用于留痕与拼装素材：匹配规则不读取该字段。落盘时同步取回的原文摘录落在
   * {@link Directive.quote_text}，消费端拼派单说明时直接使用，不再回查会话。
   */
  quote?: string;
  /**
   * 被引消息的原文摘录（落盘时按 {@link Directive.quote} 取回并截断）。
   * 旧记录或取回失败时无该字段，拼装时只显示编号。
   */
  quote_text?: string;
  // 是否已被某次派单领取。默认按未消费处理（兼容旧记录）
  consumed?: boolean;
  consumed_at?: string;
  consumed_by?: string;
  consumed_via?: string;
  /**
   * `consumed_via = "dropped"` 时记录的原因：说明插话为何未投递。
   * 与 `consumed_by` 分开记录，避免将“无进程领取”显示为“已并入派单”。
   */
  dropped_reason?: string;
  delivered?: boolean;
  delivered_at?: string;
  // 接收该插话的派单 id（与 consumed_by 同值，单独命名以便按派单批量查询已投递插话）
  delivered_by?: string;
  /**
   * 批量追加的批次标识（同一次追加产生的多条记录共享该标识）。
   *
   * 带该字段的记录必须同时带 `target`：批量只按目标派单逐条投递，不允许落入同分片的下一次补派，
   * 否则一处追加将投递给同分片所有派单。缺 `target` 的批量记录按损坏处理，不投递。
   */
  batch_id?: string;
  // 该目标在本条消息投递序列里的序号（从 1 起）。
  batch_seq?: number;
  /**
   * 落实结论，由工作进程在 `capitalist report --outcome` 里逐条回报。
   *
   * - `done`     已按该条要求完成（需说明改动位置）
   * - `not_mine` 判定不属于本派单（须说明归属派单，否则等同于丢弃）
   * - `blocked`  无法完成（说明受阻原因；不得用于规避可执行的要求）
   */
  outcome?: DirectiveOutcome;
  outcome_note?: string;
  outcome_at?: string;
}


/** 一条插话的落实结论。含义见 {@link Directive.outcome}。 */
export const DIRECTIVE_OUTCOME = Object.freeze({
  done: "done",
  not_mine: "not_mine",
  blocked: "blocked",
} as const);


export type DirectiveOutcome = (typeof DIRECTIVE_OUTCOME)[keyof typeof DIRECTIVE_OUTCOME];


// 结论的合法取值，供命令行解析使用。
export const DIRECTIVE_OUTCOMES: readonly DirectiveOutcome[] = Object.values(DIRECTIVE_OUTCOME);


/**
 * 一条插话的目标范围，用于判定插话的归属派单。
 *
 * 以下字段构成判定所需的全部事实：派单所在分片、派单标识、所属派生链，
 * 以及提问进程（仅执行中的送达场景有值）。
 */
export interface DirectiveScope {
  shard: string;
  // 该派单的派单 id。
  dispatchId?: string;
  // 该派单的派生链（重派链的链首派单 id）。
  lineage?: string;
  // 提问方的 worker id（hook 送达时才有值）。
  workerId?: string;
  /**
   * 派单所属的会话键（{@link laneKeyOf}）。
   *
   * `thread` 中若存的是会话键（旧记录，由看板写入），据此认领；未提供时只能按 workerId 比对，
   * 该类插话将无法匹配。
   */
  lane?: string;
  // 派单 id 到所属链链首 id 的映射。提供后才执行链归并。
  lineageOf?: (dispatchId: string) => string;
}

export const DIRECTIVE_SECTION_HEADER = "【用户插话，只对本次派单生效】";

// 兼容旧版本写入的间隔号标题；展示剥离与续跑分段都需识别。
const DIRECTIVE_SECTION_HEAD_RE = /^【用户插话\s*[，·]\s*只对本次派单生效】\s*$/;

export class DirectivesModel {
  private static instance: DirectivesModel | null = null;

  static of(): DirectivesModel {
    return (DirectivesModel.instance ??= new DirectivesModel());
  }

  // 插话队列的绝对路径：`<root>/.capitalist/ledger/direct.jsonl`。
  directPath(root: string): string {
    return ledgerLoc.direct(root);
  }

  /**
   * 读全部插话记录。
   *
   * 跳过 `text` 非字符串的记录。
   */
  listDirectives(root: string): Directive[] {
    return JsonFileUtils.of().readJsonl<Directive>(DirectivesModel.of().directPath(root)).filter((r) => typeof r.text === "string");
  }

  // 领取优先级：明确投递给该派单的优先，其次为本会话的，最后为无归属的。
  claimRank(r: Directive, scope: DirectiveScope): number {
    const t = String((r as { target?: string }).target ?? "");
    if (t && (t === String(scope.dispatchId ?? "") || t === String(scope.lineage ?? ""))) return 0;
    const lane = String((r as { lane?: string }).lane ?? "") || String((r as { thread?: string }).thread ?? "");
    if (lane && scope.lane && lane === String(scope.lane)) return 1;
    return 2;
  }

  // 将指令拼入 action。空指令原样返回，不产生空段落。
  spliceDirectives(action: string, directives: Directive[]): string {
    if (directives.length === 0) return action;
    const lines: string[] = [];
    for (const d of directives) {
      const body = AttachmentsRules.of().stripAttachments(d.text).replace(/\s*\n\s*/g, " ").trim();
      /*
       * 附件仅依据该插话自身的字段。字段缺失（旧记录）时才从正文解析，正文是拼接产物，
       * 其中可能混入从别处复制的路径。
       */
      const files = Array.isArray(d.atts) ? d.atts.map((p) => String(p)) : AttachmentsRules.of().attachmentsIn(d.text);
      /*
       * 监工通知（如 `guard` 权限裁决）属于执行通知，无需工作进程回报结论，因此不编号，也不列入
       * 逐条回报提示。仅需要落实结论的插话进行编号，供工作进程按编号回报（见 `capitalist report --outcome`）。
       */
      const notice = !DirectiveRefRules.of().requiresOutcome(d);
      const head = notice
        ? (body ? `- ${body}` : "")
        : (body ? `- [${DirectiveRefRules.of().directiveShortRef(d)}] ${body}` : `- [${DirectiveRefRules.of().directiveShortRef(d)}]`);
      const quoteLine = !notice && d.quote
        ? `  [引用 #${d.quote}] ${d.quote_text || "（原文未取回，仅编号）"}`
        : "";
      /*
       * 技能只写名字：派单提示词的技能块按正文点名的技能补出 SKILL.md 路径，
       * 与执行期投递时补的绝对路径同源，都由 SkillsService 解析。
       */
      const skills = !notice && Array.isArray(d.skills) ? d.skills.map((s) => String(s)).filter(Boolean) : [];
      const skillLine = !notice && skills.length ? `  [技能] ${skills.join("、")}` : "";
      const line = [head, ...(quoteLine ? [quoteLine] : []), ...(skillLine ? [skillLine] : []), ...files.map((p) => `  [附件] ${p}`)]
        .filter((l) => String(l).trim() !== "")
        .join("\n");
      if (line) lines.push(line);
    }
    // 先判定，再执行；判定结论必须逐条回报。仅当存在需要落实结论的插话时附加该提示，监工通知不在此列。
    const hint = directives.some((d) => DirectiveRefRules.of().requiresOutcome(d))
      ? "（逐条处理，每条均须给出结论，收尾时用 capitalist report 的 --outcome 逐条回报：" +
        "本派单完成写 `<编号>=done`；判定不属于本派单写 `<编号>=not_mine` 并说明归属派单；" +
        "无法完成写 `<编号>=blocked` 并说明受阻原因。存在未给结论的条目时无法收工，届时将列出缺失编号。）"
      : "";
    return DirectivesModel.of().appendSection(action, DIRECTIVE_SECTION_HEADER, [hint, ...lines]);
  }

  /**
   * 派单卡展示用正文：去掉随启动投递追加的插话段。
   *
   * `action` 落盘的是发给工作进程的完整投递快照，续跑时还要据此恢复插话；看板派单卡按派单创建时间展示，
   * 不能把之后产生的插话显示成建单原文。插话另有独立消息气泡，未完结时也会进入验收面板。
   * `spliceDirectives` 会把每条插话压成单行，段内没有空行；遇到空行即到达后续附件、记忆等系统追加段。
   */
  displayAction(action: string): string {
    const kept: string[] = [];
    let skipping = false;
    for (const line of String(action ?? "").split(/\r?\n/)) {
      if (DIRECTIVE_SECTION_HEAD_RE.test(line.trim())) {
        skipping = true;
        continue;
      }
      if (skipping) {
        if (line.trim() === "") {
          skipping = false;
          kept.push(line);
        }
        continue;
      }
      kept.push(line);
    }
    return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  /**
   * 送达或指向某个派单的插话，按记录顺序返回；是否已给结论由调用方按 isDirectiveOpen 过滤。
   *
   * 归属判定：已送达的记录仅归属 `delivered_by` 所指派单，同链其他派单不再计入；未送达的记录仅在
   * `target` 指向本派单或链首时归属本派单，供重派后的新派单领取。收工闸、验收对账与界面验收面板共用该规则。
   */
  directivesOfDispatch(rows: Directive[], dispatch: { id?: string; lineage?: string }): Directive[] {
    const id = String(dispatch.id ?? "");
    if (!id) return [];
    const lineage = String(dispatch.lineage ?? id);
    return rows.filter((r) => {
      const owner = DirectiveRefRules.of().ownerOf(r);
      if (owner) return owner === id;
      const target = String(r.target ?? "");
      return Boolean(target) && (target === id || target === lineage);
    });
  }

  /**
   * 已送达该派单、尚无结论的插话。
   *
   * 归属判定走 {@link directivesOfDispatch}，与验收对账材料、界面验收面板同一份实现：
   * 三处重复实现，会让收工闸放行而验收判定仍未闭环，且无法判断以哪一处为准。
   */
  openDirectivesOf(root: string, dispatchId: string): Directive[] {
    return DirectivesModel.of()
      .directivesOfDispatch(DirectivesModel.of().listDirectives(root), {id: dispatchId})
      .filter((r) => DirectiveRefRules.of().requiresOutcome(r) && DirectiveRefRules.of().isDirectiveOpen(r));
  }

  // 在派单正文末尾追加一段带标题的说明。
  appendSection(action: string, header: string, lines: string[]): string {
    const body = lines.filter((l) => String(l ?? "").trim() !== "").join("\n");
    if (!body) return action;
    return `${action}\n\n${header}\n${body}`;
  }
}
