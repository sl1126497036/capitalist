/** `dispatch`：立即创建一个 urgent 派单（`fillSlots` 当轮即派发）。shard 留空——临时派单单独占用一条并发线，不并入既有会话。
 *  顺序与原分支一致：暂停检查 → 去重 → 解析树字段 → 合并 → 取号 → 组装 → 落盘 → 插入/置顶 → 记事件 → 答复。 */

import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {PauseModel} from "../../../model/record/PauseModel";
import {TaskMergeRules} from "../../../model/rules/TaskMergeRules";
import {DispatchPatchModel} from "../../../model/dispatch/DispatchPatchModel";
import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";
import {AttachmentsRules} from "../../../model/rules/AttachmentsRules";
import {GroupOpsModel} from "../../../model/dispatch/GroupOpsModel";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {DirectivesService} from "../DirectivesService";
import {TakeoverService} from "../TakeoverService";
import {NewDispatchModel} from "../../../model/dispatch/NewDispatchModel";
import {NowMarkerRules} from "../../../model/rules/NowMarkerRules";
import {MessagesModel} from "../../../model/message/MessagesModel";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {SupervisorRecordModel} from "../../../model/record/SupervisorRecordModel";
import {DispatchReadsModel, Dispatch} from "../../../model/record/DispatchReadsModel";
import {DispatchWriteModel} from "../../../model/dispatch/DispatchWriteModel";
import {TasksModel} from "../../../model/record/TasksModel";
import type {SupervisorDirective, SupervisorResult} from "../../channel/DirectService";
import {DispatchTitleRules} from "../../../domain/dispatch/DispatchTitleRules";
import {DedupeService} from "../DedupeService";
import {RefsService} from "../RefsService";
import {TreeInsertService} from "../TreeInsertService";
import {SupersedeService} from "../SupersedeService";
import {RECEIPTS, RECEIPT_JOIN} from "./ReceiptsService";
import {LoopAttachmentsService} from "./shared/LoopAttachmentsService";
import {DispatchMetaService} from "./shared/DispatchMetaService";
import {LoopIdsService} from "./shared/LoopIdsService";
import {ActionLogService} from "./shared/ActionLogService";
import {ActionResultService} from "./shared/ActionResultService";
import {LoopWorkersService} from "./shared/LoopWorkersService";
import type {ActionContext, ActionEntry, DispatchEx} from "./Types";

type PreparedDispatch = {
  bound: ReturnType<LoopAttachmentsService["directiveAttachments"]>;
  boundArg: ReturnType<AttachmentsRules["bindAttachments"]>;
  nowParsed: ReturnType<NowMarkerRules["takeNowMarker"]>;
  insDecl: SupervisorDirective["insert"];
  wantNow: boolean;
  argClean: string;
  tag: string;
  body: string;
  parentTok: string;
  reject?: SupervisorResult | undefined;
};

type TreeRefs = {
  afterIds: string[];
  afterRows: Dispatch[];
  parentNode: string;
  parentWhy: string;
  groupId: string;
  supersedes?: string | undefined;
  reject?: SupervisorResult | undefined;
};

export class DispatchAction {
  private static instance: DispatchAction | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): DispatchAction {
    return (DispatchAction.instance ??= new DispatchAction());
  }

  /**
   * 落实立即执行标记：置顶并抢占槽位，成功后将 `now` 写入派单记录。
   *
   * 记录与事实保持一致：只有置顶成功才写 `now`，所以“记录里有标记”等价于“该派单直接进入执行”。
   * 失败时回报原因交给调用方写进答复，不将要求立即执行的派单静默降级成排队。
   */
  private applyNow(root: string, id: string): { ok: boolean; note: string } {
    const r = TakeoverService.of().promoteTask(root, id, {by: "supervisor"});
    if (r?.ok) {
      DispatchPatchModel.of().patchDispatch(root, id, {now: true});
      return {ok: true, note: RECEIPTS.dispatch.when.now};
    }
    const reason = r?.reason ?? RECEIPTS.guard.unknownReason;
    ActionLogService.of().detail(RECEIPTS.dispatch.log.nowFailed(reason));
    return {ok: false, note: RECEIPTS.dispatch.when.nowFailed(reason)};
  }

  // 建单前的规则整理：附件绑定、`--now` 解析、标签拆分、暂停检查。

  /**
   * `--now` 表示新建即抢占：建单时带上立即执行语义，避免补发 promote 之前该派单被排到后面。
   * `INSERT: before #G1 now` 与 `--now` 同义，由同一处 promote 处理；与 `queue` 的区别保留：queue 只插队到队首。
   */
  private prepareDispatch(root: string, d: ActionContext["d"], arg: string): PreparedDispatch {
    /*
     * 附件在组单时按指令的 `atts` 绑定，正文只保留本派单选中的图；
     * 未选中的历史截图不写入，避免后续摘除。
     */
    const bound = LoopAttachmentsService.of().directiveAttachments(root, d, arg);
    const boundArg = AttachmentsRules.of().bindAttachments(arg, bound.atts);
    const nowParsed = NowMarkerRules.of().takeNowMarker(boundArg.text);
    const insDecl = (d as SupervisorDirective).insert;
    const wantNow = nowParsed.now || insDecl?.now === true;
    const argClean = nowParsed.text;
    /*
     * 分类标签写在正文最前的方括号内，作为会话键：同类共用一个键以复用上下文，
     * 无标签归入 `misc`。拆标签的规则统一在 `splitDirectiveTag`，展示层沿用同一份。
     */
    const {tag, body} = DirectiveRefRules.of().splitDirectiveTag(argClean);
    const parentTokRaw = String((d as SupervisorDirective).parent ?? "").trim();
    // `PARENT: none` 等否定值等价于未指定父节点。
    const parentTok = /^(none|no|无|-|—)$/i.test(parentTokRaw) ? "" : parentTokRaw;
    const base = {bound, boundArg, nowParsed, insDecl, wantNow, argClean, tag, body, parentTok};
    if (!argClean) return {...base, reject: ActionResultService.of().reject(RECEIPTS.dispatch.reject.missing)};
    /*
     * 暂停调度不阻止建派单：照常写入记录，落盘时带上暂停标记（见 `PauseModel.pauseOnCreate`）。
     * 拒绝建单会让用户的指令看起来失败，而暂停只该决定该派单暂时不执行。
     */
    return base;
  }

  /**
   * 同一件事已进行中时不新派，避免两个进程执行同一任务并互相覆盖。
   * 判据与阈值在 `DedupeService`，本处只按结果答复。
   */
  private dedupeReject(root: string, p: PreparedDispatch): SupervisorResult | null {
    const dupe = p.parentTok ? null : DedupeService.of().findBusyDuplicate(root, p.body, p.tag);
    if (dupe?.kind === "dup") return ActionResultService.of().reject(RECEIPTS.dispatch.reject.dup(LoopIdsService.of().dispatchNoLabel(root, dupe.id)));
    if (dupe?.kind === "twin") return ActionResultService.of().reject(RECEIPTS.dispatch.reject.twin(LoopIdsService.of().dispatchNoLabel(root, dupe.id)));
    return null;
  }

  /**
   * 将 `PARENT` / `AFTER` 的编号或 id 翻译为记录派单 id：编号表仅用于界面，记录 id 在重派后仍可追踪。
   * 单父节点由 `PARENT` 指定，兄弟由同父派生；`AFTER` 为遗留写法，仍支持多前置与 `*` 屏障。
   */
  private resolveAfterIds(
    root: string,
    dir: SupervisorDirective,
    parentTok: string,
  ): { afterIds: string[]; afterRows: Dispatch[]; reject?: SupervisorResult } {
    const afterRefs = Array.isArray(dir.after) ? dir.after!.map((x) => String(x ?? "").trim()).filter(Boolean) : [];
    const afterRows = afterRefs.length > 0 || parentTok ? DispatchReadsModel.of().readDispatches(root) : [];
    const afterIds: string[] = [];
    for (const tok of afterRefs) {
      if (tok === "*") {
        afterIds.push("*");
        continue;
      }
      const hit = RefsService.of().resolveDispatchRef(root, afterRows, tok);
      if (!hit) return {
        afterIds,
        afterRows,
        reject: ActionResultService.of().reject(RECEIPTS.dispatch.reject.afterRefMissing(tok))
      };
      afterIds.push(String(hit.id));
    }
    return {afterIds, afterRows};
  }

  /** 父节点可以是编号、派单 id、`@N`（同批第 N 条派单）或组号；三种语义的拒绝文案在 refs 里分开。 */
  private resolveParentNode(
    root: string,
    dir: SupervisorDirective,
    parentTok: string,
    afterRows: Dispatch[],
  ): { parentNode: string; parentWhy: string; reject?: SupervisorResult } {
    const parentWhy = String(dir.parent_reason ?? "").trim();
    const pr = RefsService.of().resolveParentTokens(root, {
      msgId: String(dir.msg_id ?? ""),
      tok: parentTok,
      why: parentWhy,
      rows: afterRows,
    });
    if (!pr.ok) return {parentNode: "", parentWhy, reject: ActionResultService.of().reject(pr.error)};
    // 落盘与判定统一用“父节点”：派单 id 或组号，两者不会互相误认（派单 id 不以 G 开头）。
    return {parentNode: pr.id || (pr.asGroup ? pr.id : ""), parentWhy};
  }

  /**
   * 分组声明：`new` 新建、`join` 加入既有组。成员归属只落在派单的 `group` 字段上，组记录不存成员表。
   * 校验（取号、组是否存在、成员父一致）在 `applyGroupDecl` 里，本处只处理拒绝。
   * 接替声明换记录 id 并校验同组、目标已了结；拒绝时不取号，队列不变。
   */
  private groupAndSupersede(
    root: string,
    dir: SupervisorDirective,
    parentNode: string,
    afterRows: Dispatch[],
  ): { groupId: string; supersedes?: string | undefined; reject?: SupervisorResult | undefined } {
    let groupId = "";
    const groupDecl = dir.group;
    if (groupDecl) {
      const applied = GroupOpsModel.of().applyGroupDecl(root, groupDecl, {
        parentId: parentNode,
        rows: afterRows.length ? afterRows : DispatchReadsModel.of().readDispatches(root),
      });
      if (!applied.ok) return {groupId, reject: ActionResultService.of().reject(applied.error)};
      groupId = applied.id;
    }
    const supDecl = String(dir.supersede ?? "").trim();
    const supRows = afterRows.length ? afterRows : DispatchReadsModel.of().readDispatches(root);
    const sup = supDecl ? SupersedeService.of().resolveSupersede(root, supDecl, {rows: supRows, groupId}) : null;
    if (sup && !sup.ok) return {groupId, reject: ActionResultService.of().reject(sup.error)};
    return {groupId, supersedes: sup?.ok && sup.id ? sup.id : undefined};
  }


  // 树字段一次解析完：`AFTER` 编号 → 父节点 → 组与接替。顺序与原分支一致。
  private resolveTreeRefs(root: string, d: ActionContext["d"], p: PreparedDispatch): TreeRefs {
    const dir = d as SupervisorDirective;
    const after = this.resolveAfterIds(root, dir, p.parentTok);
    const blank: TreeRefs = {
      afterIds: after.afterIds,
      afterRows: after.afterRows,
      parentNode: "",
      parentWhy: "",
      groupId: "",
    };
    if (after.reject) return {...blank, reject: after.reject};
    const parent = this.resolveParentNode(root, dir, p.parentTok, after.afterRows);
    const refs: TreeRefs = {...blank, parentNode: parent.parentNode, parentWhy: parent.parentWhy};
    if (parent.reject) return {...refs, reject: parent.reject};
    const group = this.groupAndSupersede(root, dir, parent.parentNode, after.afterRows);
    return {...refs, groupId: group.groupId, supersedes: group.supersedes, reject: group.reject};
  }

  // 同标签且内容相似的需求合并到同一条 open 派单，action 超过 `DispatchAction.MERGE_MAX_CHARS` 时改为新建。
  private static readonly MERGE_MAX_CHARS = 6000;

  // 标签仅作必要条件，另按标题与正文开头的相似度判定，阈值 0.45；标题为空的派单不参与合并。
  private findMergeTarget(root: string, body: string, tag: string): Dispatch | undefined {
    const head = body.slice(0, 80);
    return DispatchReadsModel.of().readDispatches(root).find((x) => {
      if (x.status !== DISPATCH_STATUS.open) return false;
      const tags = (x as DispatchEx).tags;
      if (!Array.isArray(tags) || !tags.includes(tag)) return false;
      const ttl = String((x as DispatchEx).title ?? "").trim();
      if (!ttl) return false;
      return TaskMergeRules.of().titleSimilarity(ttl, head) >= 0.45;
    });
  }

  /**
   * 尝试并入同名的进行中派单。带依赖的派单不合并：并入其他派单后依赖边不随记录保存，重启会丢失执行顺序。
   * 组成员同样不合并：并入其他派单会让组少一名成员，而组的完成条件是“全体完成”，少算一名成员就可能提前放行下游。
   */
  private mergeIntoOpen(
    root: string,
    p: PreparedDispatch,
    refs: TreeRefs,
  ): SupervisorResult | null {
    if (!p.tag || refs.afterIds.length > 0 || refs.parentNode || refs.groupId) return null;
    const same = this.findMergeTarget(root, p.body, p.tag);
    if (!same) return null;
    if (String(same.action ?? "").length + p.body.length > DispatchAction.MERGE_MAX_CHARS) {
      return {
        ok: true,
        reason: "",
        detail: RECEIPTS.dispatch.mergeOverflow(
          LoopIdsService.of().dispatchNoLabel(root, same.id),
          p.tag,
          String(same.action).length,
          DispatchAction.MERGE_MAX_CHARS,
        ),
      };
    }
    const merged = `${String(same.action ?? "").trimEnd()}\n- ${p.body}`;
    /*
     * 合并派单时将选中的附件并入 `atts`，并将来源消息记入 `src_msgs`，便于追溯附件所属消息；
     * 标题沿用首次登记值，保持合并后仍可定位同一条派单。
     */
    const mergedAtts = [...new Set([...(Array.isArray(same.atts) ? same.atts.map(String) : []), ...p.boundArg.kept])];
    const mergedMsgs = p.bound.msgId ? [...new Set([...(same.src_msgs ?? []), p.bound.msgId])] : same.src_msgs;
    DispatchPatchModel.of().patchDispatch(root, same.id, {
      action: merged,
      atts: mergedAtts,
      ...DispatchMetaService.of().settlingTitle(same),
      ...(mergedMsgs && mergedMsgs.length ? {src_msgs: mergedMsgs} : {}),
    } as Partial<Dispatch>);
    LedgerModel.of().recordEvent(root, "dispatch_merged", {
      into: same.id,
      tag: p.tag,
      chars: merged.length,
      text: p.body.slice(0, 160),
      atts: mergedAtts,
    });
    /*
     * 并入的是既有派单：`--now` 不能随“未新建”一起消失，否则立即执行被静默降级成排队。
     * 对并入目标执行同一处 promote，并将标记补写到该记录上；置顶失败也要说明。
     */
    const mergedNow = p.wantNow ? this.applyNow(root, same.id) : null;
    return {
      ok: true,
      reason: "",
      // 答复须写明并入的目标派单编号，取自 thread-no.json，与守卫同源；批次标签单独注明。
      detail: [RECEIPTS.dispatch.merged(LoopIdsService.of().dispatchNoLabel(root, same.id), p.tag, merged.length), mergedNow?.note ?? ""]
        .filter(Boolean)
        .join(RECEIPT_JOIN.bit),
      // dispatch 供答复卡片查任务编号；历史记录无此字段时由答复正文回填。
      dispatch: same.id,
    };
  }

  // 领取插话附件：优先用指令固化的 `atts`，其次按 `msg_id` 回查整份消息；不从正文解析历史路径。
  private claimForDispatch(
    root: string,
    p: PreparedDispatch,
    id: string,
  ): {
    taken: ReturnType<DirectivesService["claimDirectives"]>;
    ownAtts: string[];
    srcMsgs: string[];
    actionText: string
  } {
    const taken = DirectivesService.of().claimDirectives(root, {
      shard: "",
      dispatchId: id,
      lineage: id,
      lane: DirectiveRefRules.of().laneKeyOf({shard: "", lineage: id}),
    });
    const takenAtts = taken.flatMap((x) =>
      Array.isArray(x.atts) ? x.atts.map(String) : x.msg_id ? (MessagesModel.of().attachmentsOfMessage(root, x.msg_id) ?? []) : [],
    );
    const ownAtts = [...new Set([...p.boundArg.kept, ...takenAtts.map(String)])];
    const srcMsgs = [
      ...new Set([
        ...(p.bound.msgId ? [p.bound.msgId] : []),
        ...taken.map((x) => String(x.msg_id ?? "")).filter(Boolean),
      ]),
    ];
    return {taken, ownAtts, srcMsgs, actionText: DirectivesModel.of().spliceDirectives(p.body, taken)};
  }

  /**
   * 派单模型：面板设定的 next_model 优先，其次使用宿主默认模型。
   * 插入执行的派单无既有会话可继承模型设定。
   */
  private composeAdhoc(
    root: string,
    d: ActionContext["d"],
    p: PreparedDispatch,
    refs: TreeRefs,
    id: string,
    claim: { ownAtts: string[]; srcMsgs: string[]; actionText: string },
  ): { adhoc: ReturnType<NewDispatchModel["composeDispatch"]>; adhocModel: string | undefined } {
    // 验收判据随派单落盘：判定层按本派单规则判定报告，工作进程据此自检。
    const accDecl = String((d as SupervisorDirective).acceptance ?? "").trim();
    // 后续动作随派单落盘：派单通过后据此决定是否先复核，不落盘则重启后丢失。
    const nextDecl = String((d as SupervisorDirective).next ?? "").trim();
    const adhocModel = DispatchMetaService.of().defaultDispatchModel(root, undefined);
    return {
      adhocModel,
      adhoc: NewDispatchModel.of().composeDispatch({
        id,
        shard: "",
        // 标题统一走 `DispatchTitleRules.titleOf`：声明标题优先，未写时才按验收判据或正文兜底。
        title: DispatchTitleRules.of().titleOf({
          title: String((d as SupervisorDirective).title ?? ""),
          shard: "",
          acceptance: accDecl,
          action: p.body,
        }),
        action: claim.actionText,
        source: "adhoc",
        attempt: 1,
        urgent: true,
        // `atts` 在建单时固化，重派按此字段重建附件行。
        atts: claim.ownAtts,
        srcMsg: p.bound.msgId,
        srcMsgs: claim.srcMsgs,
        ...(p.tag ? {tags: [p.tag]} : {}),
        // `after` 保存供 fillSlots 每轮重算，重启与重派后执行顺序保持不变。
        ...(refs.afterIds.length ? {after: refs.afterIds} : {}),
        // `parent` 与 `parent_reason` 一起落盘，缺理由时重启后无法判定该依赖是否为必需。
        ...(refs.parentNode ? {parent: refs.parentNode, parentReason: refs.parentWhy} : {}),
        // 组成员归属只落这一处；重派由建单工厂的 `tree` 继承键自动带上。
        ...(refs.groupId ? {group: refs.groupId} : {}),
        // 接替关系随单落盘，组判定据此将补派与原事项合并。
        ...(refs.supersedes ? {supersedes: refs.supersedes} : {}),
        ...(accDecl ? {acceptance: accDecl} : {}),
        ...(nextDecl ? {next: nextDecl} : {}),
        ...(adhocModel ? {model: adhocModel} : {}),
      }) as ReturnType<NewDispatchModel["composeDispatch"]>,
    };
  }

  // 取号、领取附件、组装并落盘，最后写建单事件。
  private buildAdhoc(root: string, d: ActionContext["d"], p: PreparedDispatch, refs: TreeRefs, id: string): void {
    const claim = this.claimForDispatch(root, p, id);
    const {adhoc, adhocModel} = this.composeAdhoc(root, d, p, refs, id, claim);
    NewDispatchModel.of().commitDispatch(root, adhoc);
    // 结构插入：细节在 `TreeInsertService`（记录先改、进程后停，失败不回滚建单）。
    if (p.insDecl) {
      const resolve = (rows: Dispatch[], tok: string) => RefsService.of().resolveDispatchRef(root, rows, tok);
      TreeInsertService.of().applyInsertNow(root, id, p.insDecl, (d as SupervisorDirective).insert_mode, resolve, ActionLogService.of().detail);
    }
    const accDecl = String((d as SupervisorDirective).acceptance ?? "").trim();
    LedgerModel.of().recordEvent(root, "dispatch_open", {
      dispatch: id,
      shard: "",
      action: claim.actionText,
      source: "adhoc",
      attempt: 1,
      model: adhocModel ?? "",
      directives: claim.taken.length,
      urgent: true,
      tag: p.tag,
      atts: claim.ownAtts,
      src_msg: p.bound.msgId,
      after: refs.afterIds,
      parent: refs.parentNode,
      parent_reason: refs.parentWhy,
      group: refs.groupId,
      acceptance: accDecl,
    });
  }

  // 答复按槽位占用如实标注是否会立即执行。
  private whenNoteOf(root: string, refs: TreeRefs, nowApplied: { note: string } | null): string {
    // 暂停优先：该派单已写入记录但无进程，答复不能写“本轮启动进程”。
    if (PauseModel.of().readPause(root) !== null) return RECEIPTS.dispatch.when.paused;
    if (nowApplied) return nowApplied.note;
    if (refs.parentNode) return RECEIPTS.dispatch.when.parent(refs.parentNode, refs.parentWhy);
    if (refs.afterIds.length) return RECEIPTS.dispatch.when.after(refs.afterIds.join("、"));
    const cap = Math.max(1, Number(SupervisorRecordModel.of().loadSupervisor(root)?.max_workers ?? 1) || 1);
    const busy = LoopWorkersService.of().liveWorkers(root).length;
    return busy < cap ? RECEIPTS.dispatch.when.slot : RECEIPTS.dispatch.when.full(busy, cap);
  }

  // 取号、建单、置顶与答复组装。
  private dispatchResult(root: string, d: ActionContext["d"], p: PreparedDispatch, refs: TreeRefs): SupervisorResult {
    const issued = LoopIdsService.of().issueDispatchId(root);
    if (!issued.id) return ActionResultService.of().reject(RECEIPTS.dispatch.reject.issueFailed(issued.error?.message ?? RECEIPTS.guard.idLock));
    const id = issued.id;
    this.buildAdhoc(root, d, p, refs, id);
    /*
     * `--now` 建单当轮置顶抢占：`promoteTask` 写 `promoted_at`，成功后补写 `now` 标记；
     * 失败不阻断建单，但原因写进答复，不静默降级。
     */
    const nowApplied = p.wantNow ? this.applyNow(root, id) : null;
    /*
     * 未识别的 `--now` 不并入正文，也不擅自生效，答复说明：
     * 整条指令只带这一处时按普通排队处理；已按立即执行处理、正文里还留一处时，
     * 说明多余的标记未解析，避免标记已写入却未生效、用户无从察觉。
     */
    const strayNote = p.nowParsed.stray ? (p.wantNow ? RECEIPTS.dispatch.nowExtra : RECEIPTS.dispatch.nowMisplaced) : "";
    return {
      ok: true,
      reason: "",
      detail: [
        RECEIPTS.dispatch.done(LoopIdsService.of().dispatchNoLabel(root, id) || id, p.argClean.slice(0, 80), this.whenNoteOf(root, refs, nowApplied)),
        strayNote,
      ]
        .filter(Boolean)
        .join(RECEIPT_JOIN.bit),
      // urgent 标识插队单，回显前缀据此显示。
      urgent: true,
      // dispatch 供执行答复卡查任务编号。
      dispatch: id,
    };
  }

  run(ctx: ActionContext): SupervisorResult {
    const {root, arg, d} = ctx;
    if (!arg) return ActionResultService.of().reject(RECEIPTS.dispatch.reject.missing);
    if (arg.length > 4000) return ActionResultService.of().reject(RECEIPTS.dispatch.reject.tooLong);
    const p = this.prepareDispatch(root, d, arg);
    if (p.reject) return p.reject;
    const dupeReject = this.dedupeReject(root, p);
    if (dupeReject) return dupeReject;
    const refs = this.resolveTreeRefs(root, d, p);
    if (refs.reject) return refs.reject;
    return this.mergeIntoOpen(root, p, refs) ?? this.dispatchResult(root, d, p, refs);
  }

  static readonly entry: ActionEntry = {action: "dispatch", run: (ctx) => DispatchAction.of().run(ctx)};
}
