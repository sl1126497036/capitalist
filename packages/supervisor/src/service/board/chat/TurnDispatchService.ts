/**
 * 回复动作落盘：折算动作归属并写入指令，无动作但带建议时登记下一步。结果交回 chatTurn 结算。
 */

import {AttachmentsRules} from "../../../model/rules/AttachmentsRules";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {MemoryModel} from "../../../model/record/MemoryModel";
import {MessagesModel} from "../../../model/message/MessagesModel";
import {DirectService} from "../../channel/DirectService";
import {ParseReplyService, type ParsedAction, type ParsedReply} from "../../channel/ParseReplyService";
import {AmendTargetRules, type AmendPlanTarget} from "../../../model/rules/AmendTargetRules";
import {MessageRenderService} from "../message/MessageRenderService";
import {CmdArgsService} from "../command/CmdArgsService";
import {SourcesService} from "../message/SourcesService";
import {ChatSettleService, type ChatVerdict} from "./ChatSettleService";
import {MessageWriteService} from "./MessageWriteService";
import type {TurnFacts, TurnRequest} from "./ChatTurnService";


/**
 * 会携带技能的动作：命中动作将正文下发成派单，技能名随正文一起下发。
 * `skip` / `set-next` 等不改派单正文的动作不追加，避免写入无关记录。
 */
const SKILL_ACTIONS = new Set(["dispatch", "amend", "fix", "diagnose"]);


// 动作落盘共用的上下文：记录根、本轮消息、会话线索与已选附件。
interface ActDispatchCtx {
  root: string;
  text: string;
  shots: ReturnType<MessagesModel["recentShots"]>;
  userMsg: ReturnType<MessageWriteService["recordUserMessage"]>;
  skillLine: string;
  talkDispatch: string;
  talkNo: string;
  talkNoNum: number;
  me: TurnFacts["me"];
  threadDispatch: TurnFacts["threadDispatch"];
}


// 单条动作落盘答复。
interface SingleActResult {
  ok: boolean;
  id: string;
  failNote: string;
}


// amend 批量落盘答复：整处要么全部生效，要么补偿为未执行。
interface AmendBatchResult {
  ok: boolean;
  ids: string[];
  texts: string[];
  landed: string[];
  failNote: string;
  override: string;
  action: string;
  verdict: ChatVerdict;
  // 本批写到的批次序号，供跨动作累计。
  nextSeq: number;
}


// 逐条写入的明细：已写记录、写入标签、去重提示、批次序号与首个写入错误。
interface AmendWriteResult {
  ids: string[];
  landed: string[];
  dupNotes: string[];
  nextSeq: number;
  writeError: string;
}


// 单条动作折算后的准备结果：归属动作名、落盘正文、已选附件与可能的整处拒绝原因。
interface PreparedAct {
  actionName: string;
  directiveArg: string;
  chosen: string[];
  arg: string;
  rejectNote: string;
}


// 监工一轮动作落盘后的结算汇总，供收尾帧与事件记录使用。
export interface DispatchOutcome {
  acted: boolean;
  directiveId: string;
  dispatchText: string;
  applied: string;
  settleVerdict: ChatVerdict;
  settleDispatch: string;
  settleAction: string;
  settleError: string;
  multiDirectiveIds: string[];
}


// 动作循环收集结果：落盘记录、文本、失败原因与首次结算规则。
interface ActLoopResult {
  okIds: string[];
  okTexts: string[];
  failNotes: string[];
  acted: boolean;
  settleAction: string;
  settleVerdict: ChatVerdict;
  appliedOverride: string;
  memoryNotes: string[];
}


// ---- 动作归属 ----

interface ThreadActionInput {
  // 用户这一轮的原话，用于识别“补充”与“另开派单”。
  text: string;
  // 对应会话的派单 id；为空表示不是会话内的对话（监工全局对话）。
  talkTarget: string;
  // 对应派单的任务编号（界面上的 #N）。
  talkNo: string;
  action: string;
  arg: string;
  // 对应派单当前状态。
  status: string;
  /**
   * 动作是否带树字段（`PARENT` / `GROUP` / `ACCEPTANCE` / `NEXT` / `AFTER` / `SUPERSEDE` / `INSERT`）。
   *
   * 树字段只在新节点上有意义，折算成追加会丢掉。带树字段即按新建处理，
   * 不因“补充”措辞折成追加。
   */
  structural?: boolean;
  /**
   * 动作是否带显式目标清单（`TARGETS:` 行，至少一项）。
   *
   * 全局对话默认不许 amend（新要求建新派单）；带清单的 amend 是“按编号给已有派单追加”，
   * 是唯一按追加保留的情形。会话内不作此区分：仍只改当前派单。
   */
  targets?: boolean;
}


interface ThreadActionResult {
  action: string;
  arg: string;
}


/**
 * 明确表示另起一个派单的说法。命中即新建，不折算追加。
 *
 * “追加派单”“补一张”等字面带“追加 / 补”的说法同样表示新建，优先于补充词判定：
 * 只看“追加”“补”两个字会误判为对当前派单的补充。
 */
const NEW_TASK_WORDS = [
  "新开",
  "另开",
  "新建",
  "新派",
  "另派",
  "再派",
  "再开",
  "再建",
  "另一单",
  "另一个单",
  "另一张单",
  "新任务",
  "另一个任务",
  "新的任务",
  "新的单",
  "单独一单",
  "单独开",
  "独立一单",
  "追加派单",
  "追加一单",
  "追加一张",
  "追加一个",
  "追加任务",
  "补一张",
  "补一单",
  "补一个",
  "补充一张",
  "补充一单",
  "加一单",
  "加一张",
  "开一单",
  "开一张",
  "开个单",
  "再来一单",
];


/**
 * 明确表示补充或更正的说法。只有会话内命中词表才折算成追加。
 *
 * 不写单独一个“追加”“补”“加”：上述字眼在“追加派单”“补一张”里表示新建，
 * 单独出现时也无法判定归属，按新建处理。
 */
const SUPPLEMENT_WORDS = [
  "补充",
  "补一句",
  "补一条",
  "补上",
  "再补",
  "追补",
  "追加要求",
  "追加一句",
  "追加说明",
  "追加内容",
  "追加条件",
  "追加一条",
  "更正",
  "改正",
  "改口",
  "修正",
  "改成",
  "改为",
  "细化",
  "收紧",
  "说清楚",
  "漏了",
  "忘了说",
  "还有一点",
  "再说明",
  "应该是",
  "不对",
];


/**
 * 指代当前派单的说法。与补充词分开：指代词本身不表示“补充”，只是将要求指向当前派单，
 * 单独出现时仍按新建处理，和其它信号合起来才折算。
 */
const REFER_WORDS = ["这个", "这张", "这条", "这单", "该单", "刚才", "上面说的", "当前这单"];

export class TurnDispatchService {
  private static instance: TurnDispatchService | null = null;

  static of(): TurnDispatchService {
    return (TurnDispatchService.instance ??= new TurnDispatchService());
  }

  /**
   * 单条指令落盘：确定目标派单、写入一条监工指令，返回执行成败与动作名。
   * 可用动作清单属内部信息，失败原因截断后再写入用户可见文案。
   */
  private dispatchSingleAct(
    ctx: ActDispatchCtx, act: ParsedAction, chosen: string[], directiveArg: string, actionName: string,
  ): SingleActResult {
    const target =
      ctx.talkDispatch || MessageRenderService.of().targetFromText(ctx.root, ctx.text) || String(ctx.me?.dispatch ?? ctx.threadDispatch?.id ?? "");
    const w = DirectService.of().appendSupervisorDirective(ctx.root, {
      action: actionName,
      arg: directiveArg,
      confirm: true,
      msg_id: ctx.userMsg.id,
      atts: chosen,
      target,
      ...ParseReplyService.of().treeDirectiveFields(act),
      // 解析层判定用户要求重新运行时，单条追加同样获准重开已结束的派单。
      ...(actionName === "amend" && act.rerun === true ? {reopen: true} : {}),
      via: "capitalist",
    });
    if (!w.ok) {
      const head = String(w.error || "动作未执行").split("可用动作")[0] ?? "";
      const why = head.replace(/[：:，,]\s*$/, "");
      return {ok: false, id: "", failNote: `${actionName}：${why}`};
    }
    const why = w.rec.result?.ok === false ? w.rec.result.reason : "";
    if (why) {
      return {ok: false, id: "", failNote: `${actionName}：${why}`};
    }
    return {ok: true, id: String(w.rec?.id ?? ""), failNote: ""};
  }

  // 按规划逐条写追加指令；同消息重发按（批次、目标、去空白正文）去重，不重复写入。
  private writeAmendTargets(
    ctx: ActDispatchCtx, act: ParsedAction, chosen: string[], directiveArg: string,
    targets: readonly AmendPlanTarget[], batchSeq: number,
  ): AmendWriteResult {
    const stripNo = (s: string): string =>
      String(s ?? "").replace(/^\s*#\s*\d{1,4}\s*/, "").replace(/\s+/g, "");
    const ids: string[] = [];
    const landed: string[] = [];
    const dupNotes: string[] = [];
    let writeError = "";
    let seq = batchSeq;
    for (const t of targets) {
      const label = AmendTargetRules.of().noLabel(t.no);
      const fullArg = `${label} ${directiveArg}`;
      // 同一消息重发时按（批次、目标、去空白正文）对未消费记录去重，不重复写入。
      const dup = DirectService.of().listSupervisorDirectives(ctx.root).some(
        (r) =>
          r.consumed !== true &&
          String(r.batch_id ?? "") === ctx.userMsg.id &&
          String(r.target ?? "") === t.id &&
          stripNo(r.arg) === stripNo(fullArg),
      );
      if (dup) {
        dupNotes.push(`${label} 已有同内容的追加尚未执行，未重复投递`);
        continue;
      }
      const one = DirectService.of().appendSupervisorDirective(ctx.root, {
        action: "amend",
        arg: fullArg,
        confirm: true,
        msg_id: ctx.userMsg.id,
        atts: chosen,
        target: t.id,
        batch_id: ctx.userMsg.id,
        batch_seq: seq + 1,
        ...(t.reopen ? {reopen: true} : {}),
        ...(act.scope ? {scope: act.scope} : {}),
        ...(act.why ? {why: act.why} : {}),
        via: "capitalist",
      });
      if (!one.ok) {
        writeError = String(one.error || "指令写入失败");
        break;
      }
      seq += 1;
      ids.push(String(one.rec.id));
      landed.push(label);
    }
    return {ids, landed, dupNotes, nextSeq: seq, writeError};
  }

  /**
   * amend 批量追加：一处追加展开成 N 条指令，一条一个目标派单。
   * 任一条写入失败即将已写入的指令补偿为未执行，保持“一处原子”，避免部分目标生效、其余未生效。
   */
  private dispatchAmendBatch(
    ctx: ActDispatchCtx, act: ParsedAction, chosen: string[], directiveArg: string, actionName: string,
    batchSeq: number, deliveredSoFar: number,
  ): AmendBatchResult {
    const plan = AmendTargetRules.of().planAmend({
      text: directiveArg,
      targets: act.targets,
      status: act.status,
      scope: act.scope,
      why: act.why,
      rerun: act.rerun === true,
      candidates: AmendTargetRules.of().amendCandidatesOf(SourcesService.of().readDispatchesBoard(ctx.root)),
      wording: ctx.text,
      threadNo: ctx.talkNoNum,
      usedInMessage: deliveredSoFar,
    });
    if (!plan.ok) {
      return {
        ok: false, ids: [], texts: [], landed: [], failNote: `amend：${plan.reasons.join("；")}`,
        override: "", action: actionName, verdict: "answered_only", nextSeq: batchSeq,
      };
    }
    const w = TurnDispatchService.of().writeAmendTargets(ctx, act, chosen, directiveArg, plan.targets, batchSeq);
    if (w.writeError) {
      // 补偿：已写入的记录置为“未执行”，避免半批生效。
      for (const id of w.ids) {
        DirectService.of().markSupervisorDirective(ctx.root, id, {
          ok: false,
          reason: `批次写入失败（${w.writeError}），整处未执行`,
          detail: "",
        });
      }
      return {
        ok: false, ids: [], texts: [], landed: [], failNote: `amend：写入失败，整处未执行（${w.writeError}）`,
        override: "", action: actionName, verdict: "answered_only", nextSeq: w.nextSeq,
      };
    }
    if (w.ids.length === 0) {
      return {
        ok: false, ids: [], texts: [], landed: [],
        failNote: `amend：${w.dupNotes.join("；") || "未写入任何追加"}`,
        override: "", action: actionName, verdict: "answered_only", nextSeq: w.nextSeq,
      };
    }
    const override =
      `已追加到 ${w.landed.join("、")}${plan.notes.length ? `（${plan.notes.join("；")}）` : ""}` +
      `${w.dupNotes.length ? `；${w.dupNotes.join("；")}` : ""}`;
    return {
      ok: true, ids: w.ids, texts: [directiveArg], landed: w.landed, failNote: "", override,
      action: actionName, verdict: ChatSettleService.of().chatVerdictOf(actionName, directiveArg), nextSeq: w.nextSeq,
    };
  }

  /**
   * 单条动作的折算准备：选附件、绑定正文、按树字段与会话上下文折算归属动作。
   * 不写记录；范围已写但清单缺失等整处拒绝情形经 `rejectNote` 返回。
   */
  private prepareAct(
    ctx: ActDispatchCtx, act: ParsedAction, multi: boolean, anyAtt: boolean,
  ): PreparedAct {
    const picks = anyAtt ? (act.shots ?? []) : undefined;
    const chosen = CmdArgsService.of().pickShots(picks, anyAtt && multi ? [] : ctx.userMsg.atts, ctx.shots);
    if (act.shots) {
      LedgerModel.of().recordEvent(ctx.root, "attachments_picked", {
        action: act.action,
        msg_id: ctx.userMsg.id,
        picks: act.shots,
        kept: chosen,
        candidates: ctx.shots.map((s) => s.path),
      });
    }
    const arg = AttachmentsRules.of().bindAttachments(act.arg, chosen).text;
    /*
     * 推翻说明随派单正文下发，工作进程与验收可了解本次是刻意推翻旧规则，
     * 否则会按“两套并存”处理。答复仍用原文，不把说明写入气泡。
     */
    const withSkill = SKILL_ACTIONS.has(String(act.action)) ? `${arg}${ctx.skillLine}` : arg;
    /*
     * 树字段只对新节点有意义：带上 PARENT / GROUP / ACCEPTANCE 等的动作按新建处理，
     * 折算成追加会丢掉这些字段。
     */
    const structural = Boolean(
      act.parent || act.group || act.acceptance || act.next || act.after?.length || act.supersede || act.insert,
    );
    // 用户在会话里明确表示补充时归属所在会话对应的派单；其余按新建，见 `resolveThreadAction`。
    const talkTarget = String(ctx.talkDispatch ?? "").trim();
    const threadDisp = talkTarget
      ? SourcesService.of().readDispatchesBoard(ctx.root).find((x) => String(x.id) === talkTarget)
      : undefined;
    const revised = TurnDispatchService.of().resolveThreadAction({
      text: ctx.text,
      talkTarget,
      talkNo: ctx.talkNo,
      action: String(act.action),
      arg: act.revoke ? `${withSkill}\n\n本次作废：${act.revoke}` : withSkill,
      status: String(threadDisp?.status ?? ""),
      structural,
      targets: Boolean(act.targets?.length),
    });
    /*
     * 写了范围原话却未写清单：不展开、不推断，整处拒绝并说明改法。
     * 先于批量分支处理，否则会被视为单个追加写入队列（无目标，任何进程均无法领取）。
     * 同时看模型的原始动作：全局对话会将不带 `TARGETS` 的 amend 折成 dispatch，
     * 只看折算后的动作名会漏掉“范围写了、清单未写”的批量残稿，进而新建一个派单。
     */
    let rejectNote = "";
    if (
      (revised.action === "amend" || String(act.action) === "amend") &&
      !act.targets?.length &&
      String(act.scope ?? "").trim()
    ) {
      rejectNote =
        `amend：范围表述缺少 TARGETS 清单（“${String(act.scope).trim()}”）：先展开成编号清单再追加，未写入`;
    }
    return {actionName: revised.action, directiveArg: revised.arg, chosen, arg, rejectNote};
  }

  // 无动作但带建议：登记为下一步要求，下一轮生效。
  private registerNextStep(
    root: string, userMsg: ReturnType<MessageWriteService["recordUserMessage"]>, want: string,
  ): DispatchOutcome {
    const arg = AttachmentsRules.of().bindAttachments(want, userMsg.atts).text;
    const outcome: DispatchOutcome = {
      acted: false, directiveId: "", dispatchText: arg, applied: "",
      settleVerdict: "answered_only", settleDispatch: "", settleAction: "",
      settleError: "", multiDirectiveIds: [],
    };
    const w = DirectService.of().appendSupervisorDirective(root, {
      action: "set-next",
      arg,
      confirm: false,
      via: "capitalist",
      msg_id: userMsg.id,
      atts: userMsg.atts,
    });
    if (w.ok) {
      outcome.acted = true;
      outcome.directiveId = String(w.rec?.id ?? "");
      outcome.applied = "已登记为下一步要求，下一轮生效";
      outcome.settleVerdict = "queued";
      outcome.settleAction = "set-next";
      outcome.settleDispatch = outcome.directiveId;
    } else {
      outcome.applied = `登记失败：${w.error}`;
      outcome.settleError = outcome.applied;
    }
    return outcome;
  }

  // 逐条动作折算、落盘并收集答复；不做最终文案汇总。
  private runActLoop(
    root: string, req: TurnRequest, facts: TurnFacts, parsed: ParsedReply,
    userMsg: ReturnType<MessageWriteService["recordUserMessage"]>, shots: ReturnType<MessagesModel["recentShots"]>, skillLine: string,
  ): ActLoopResult {
    const {text} = req;
    const {me, threadDispatch, talkDispatch, talkNo, talkNoNum} = facts;
    const multi = parsed.acts.length > 1;
    const anyAtt = parsed.acts.some((a) => a.shots !== undefined);
    const okTexts: string[] = [];
    const okIds: string[] = [];
    const failNotes: string[] = [];
    // 批量追加：投递数（上限累计）与批次序号；覆盖通用执行说明。
    let batchSeq = 0;
    let batchDelivered = 0;
    let appliedOverride = "";
    const memoryNotes: string[] = [];
    const result: ActLoopResult = {
      okIds,
      okTexts,
      failNotes,
      acted: false,
      settleAction: "",
      settleVerdict: "answered_only",
      appliedOverride: "",
      memoryNotes,
    };
    const actCtx: ActDispatchCtx = {
      root,
      text,
      shots,
      userMsg,
      skillLine,
      talkDispatch,
      talkNo,
      talkNoNum,
      me,
      threadDispatch
    };
    for (const act of parsed.acts) {
      if (!act.action || act.action === "none") continue; // 无动作即纯对话，不视为失败上报。
      if (act.action === "remember") {
        const note = String(act.arg ?? "").trim();
        if (!note) {
          failNotes.push("记忆内容为空，未保存");
          continue;
        }
        const saved = MemoryModel.of().rememberLesson(root, note, "", "habit");
        memoryNotes.push(
          saved
            ? "已记入习惯记忆，可在记忆面板修改或删除"
            : "该内容曾被删除，本次未自动恢复；可在记忆面板手动新增",
        );
        continue;
      }
      const p = TurnDispatchService.of().prepareAct(actCtx, act, multi, anyAtt);
      if (p.rejectNote) {
        failNotes.push(p.rejectNote);
        continue;
      }
      if (p.actionName === "amend" && act.targets && act.targets.length > 0) {
        const batch = TurnDispatchService.of().dispatchAmendBatch(
          actCtx, act, p.chosen, p.directiveArg, p.actionName, batchSeq, batchDelivered,
        );
        batchSeq = batch.nextSeq;
        if (!batch.ok) {
          failNotes.push(batch.failNote);
          continue;
        }
        batchDelivered += batch.ids.length;
        okIds.push(...batch.ids);
        okTexts.push(...batch.texts);
        result.acted = true;
        if (!result.settleAction) {
          result.settleAction = batch.action;
          result.settleVerdict = batch.verdict;
        }
        appliedOverride = batch.override;
        continue;
      }
      const one = TurnDispatchService.of().dispatchSingleAct(actCtx, act, p.chosen, p.directiveArg, p.actionName);
      if (!one.ok) {
        failNotes.push(one.failNote);
        continue;
      }
      result.acted = true;
      okIds.push(one.id);
      okTexts.push(p.arg);
      if (!result.settleAction) {
        result.settleAction = p.actionName;
        result.settleVerdict = ChatSettleService.of().chatVerdictOf(p.actionName, p.arg);
      }
    }
    result.appliedOverride = appliedOverride;
    return result;
  }

  /**
   * 解析模型回复后的动作落盘：逐条动作折算归属、写指令；无动作但带建议时登记为下一步。
   * 只写记录与状态，不发收尾帧；结算结果汇总回交给调用方。
   */
  dispatchSupervisorReply(
    root: string, req: TurnRequest, facts: TurnFacts, parsed: ParsedReply,
    userMsg: ReturnType<MessageWriteService["recordUserMessage"]>, shots: ReturnType<MessagesModel["recentShots"]>,
    skillLine: string,
  ): DispatchOutcome {
    const want = parsed.want;
    const outcome: DispatchOutcome = {
      acted: false, directiveId: "", dispatchText: "", applied: "",
      settleVerdict: "answered_only", settleDispatch: "", settleAction: "",
      settleError: "", multiDirectiveIds: [],
    };

    if (parsed.acts.length) {
      const loop = TurnDispatchService.of().runActLoop(root, req, facts, parsed, userMsg, shots, skillLine);
      outcome.acted = loop.acted;
      outcome.settleAction = loop.settleAction;
      outcome.settleVerdict = loop.settleVerdict;
      const multi = parsed.acts.length > 1;
      if (loop.okIds.length) {
        outcome.directiveId = loop.okIds[0]!;
        outcome.settleDispatch = loop.okIds[0]!;
        outcome.dispatchText = loop.okTexts.join("\n");
        outcome.applied =
          loop.appliedOverride ||
          TurnDispatchService.of().convertedNoteOf(parsed.acts, outcome.settleAction, multi) ||
          (multi
            ? `已执行 ${loop.okIds.length} 项动作`
            : outcome.settleAction === "dispatch"
              ? "已加入队列"
              : `已执行 ${outcome.settleAction}${loop.okTexts[0] ? `：${loop.okTexts[0].slice(0, 60)}` : ""}`);
      }
      if (loop.failNotes.length) {
        // 失败原因只写入“拒绝”行，不并入回复正文。
        outcome.settleError = `未执行：${loop.failNotes.join("；")}`;
      }
      if (loop.memoryNotes.length) {
        const memoryText = loop.memoryNotes.join("；");
        outcome.applied = outcome.applied ? `${outcome.applied}；${memoryText}` : memoryText;
        if (!outcome.settleAction) outcome.settleAction = "remember";
      }
      if (loop.okIds.length > 1) outcome.multiDirectiveIds = loop.okIds;
    } else if (want) {
      return TurnDispatchService.of().registerNextStep(root, userMsg, want);
    }
    return outcome;
  }

  // 比对前去掉空白：用户常写成“补 充”“改 成”，带空格时词表无法命中。
  private tightText(text: string): string {
    return String(text ?? "").replace(/\s+/g, "");
  }

  private hasAny(text: string, words: readonly string[]): boolean {
    const s = TurnDispatchService.of().tightText(text);
    return words.some((w) => s.includes(w));
  }

  /**
   * 全局对话把未点名的 amend 折成新建时，默认答复“已加入队列”看不出归属已变，用户会以为追加成功。
   * 结算动作是 dispatch 而模型写的是 amend 即本次折算；多动作按“已执行 N 项”汇报，不另行说明。
   */
  private convertedNoteOf(acts: readonly ParsedAction[], settleAction: string, multi: boolean): string {
    if (multi || settleAction !== "dispatch") return "";
    return acts.some((a) => String(a.action) === "amend")
      ? "已按新建派单处理：amend 未写目标编号，无法确定追加对象"
      : "";
  }

  // 用户原话是否点名了某个派单（`#12`）；点名才算“明确指向某个派单”。
  private citesTaskNo(text: string): boolean {
    return /#\s*\d{1,4}\b/.test(String(text ?? ""));
  }

  // 用户原话是否点名了指定任务号；`#1` 不匹配 `#12`。
  private citesNo(text: string, no: string): boolean {
    const n = String(no ?? "").trim();
    if (!/^\d{1,4}$/.test(n)) return false;
    return new RegExp(`#\\s*${n}(?!\\d)`).test(String(text ?? ""));
  }

  // 正文是否以寻址编号开头（`#12 …`）。编号是模型点名的目标派单，执行层按编号定位。
  private citesAddress(arg: string): boolean {
    return /^\s*#\s*\d{1,4}(?!\d)/.test(String(arg ?? ""));
  }

  /**
   * 解析动作归属：会话内只有用户明确表示补充或更正、且动作不带树字段时，`dispatch` 才折算成 `amend`。
   * 全局对话没有会话，归属只看动作自身：`TARGETS` 清单或正文编号已点名目标派单的 `amend` 保留为追加。
   */
  resolveThreadAction(i: ThreadActionInput): ThreadActionResult {
    const action = String(i.action ?? "");
    const keep = {action: i.action, arg: i.arg};
    const inThread = Boolean(String(i.talkTarget ?? "").trim());

    if (action === "dispatch") {
      if (!inThread) return keep;
      if (TurnDispatchService.of().hasAny(i.text, NEW_TASK_WORDS)) return keep;
      if (i.structural) return keep;
      /*
       * 判据以用户原话为准：原话点名了当前任务号，即针对对应派单修改，无需再命中补充词；
       * 未点名时看补充词与指代词，两者均为辅助信号，均不命中按新建处理。
       */
      const pointsHere = TurnDispatchService.of().citesNo(i.text, String(i.talkNo ?? ""));
      if (!pointsHere && !TurnDispatchService.of().hasAny(i.text, SUPPLEMENT_WORDS) && !TurnDispatchService.of().hasAny(i.text, REFER_WORDS)) return keep;

      const arg = TurnDispatchService.of().citesAddress(i.arg) ? i.arg : `${i.talkNo ? `#${i.talkNo} ` : ""}${i.arg}`;
      return {action: "amend", arg};
    }

    /*
     * 全局对话的 amend 只能由动作自身给出目标：正文带编号时执行层按编号定位，保留即可投递为插话；
     * 折成新建会连编号一起丢掉，追加就变成新派单。带 `TARGETS` 的批量追加仍按清单投递，
     * 两者都没有才按新建处理，答复里说明归属已改。
     */
    if (action === "amend" && !inThread && i.targets !== true) {
      if (TurnDispatchService.of().citesAddress(i.arg)) return keep;
      const namedByUser = TurnDispatchService.of().citesTaskNo(i.text) && TurnDispatchService.of().hasAny(i.text, SUPPLEMENT_WORDS);
      if (!namedByUser && i.arg) return {action: "dispatch", arg: i.arg};
    }
    return keep;
  }
}
