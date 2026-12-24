/** 回复解析：将模型输出切成“正文 / 待办 / 动作 / 树字段”，只认行首标记（`DO:` / `PARENT:` / `GROUP:` / `INSERT:` …）。
 *  行中出现的标记一律当正文——工作进程常在自己的说明里引用这些字样，误切会将正文写入树字段。 */

import {ATT_LINE, AttShotsService} from "./AttShotsService";
import {
  ACCEPTANCE_LINE,
  AFTER_LINE,
  GROUP_LINE,
  INSERT_LINE,
  INSERT_MODE_LINE,
  PARENT_LINE,
  PARENT_REASON_LINE,
  RERUN_LINE,
  REVOKE_LINE,
  SCOPE_LINE,
  STATUS_LINE,
  SUPERSEDE_LINE,
  TARGETS_LINE,
  NEXT_LINE,
  TITLE_LINE,
  WHY_LINE,
  TreeLinesService,
  type InsertRef
} from "./TreeLinesService";


// 仅剥离 `ACTION:` 开头的一个已知动作词，不处理句中词，也不做语义判断。
const LEGACY_VERB = /^\s*(pause|resume|concurrency|retry|set-next|dispatch|ask|instruct|intervene)\s+/i;


// 监工会话的动作行：`DO: dispatch 查一下长列表卡顿` -> `{action:"dispatch", arg:"查一下…"}`。只认行首（允许前导空白），避免误切正文。
const DO_LINE = /^\s*DO:\s*([a-zA-Z-]+)\s*([\s\S]*)$/;


/*
 * 明确“无值”的写法。两个词表并存是现状，不是笔误：
 * 认 `no` 的字段（acceptance / parent / group / supersede）由模型常用的英文写法演化而来；
 * 不认 `no` 的字段（revoke / parentReason / after / title）保留原样，`no` 仍按字面值处理。
 * 统一词表会改变解析结果，须单独评估。
 */
const NONE_OR_NO = /^(?:none|no|无|-|—)$/i;


// `RERUN:` 行的取值：只认明确的是/否，其余视为未判断。
const RERUN_YES = ["yes", "true", "y", "是", "要", "需要"] as const;
const RERUN_NO = ["no", "false", "n", "否", "不", "不需要"] as const;

const NONE_ONLY = /^(?:none|无|-|—)$/i;


/**
 * 树字段的集合。`ParsedReply`（单动作兼容）与 `ParsedAction`（每个动作）均满足该集合，
 * 于是 `treeDirectiveFields` 只认这一份形状，不必区分调用方传的是整条还是单条。
 *
 * 字段只在此处列举一次，`ParsedAction` 直接继承。若在两处分别声明，新增树字段时容易只补其中一处，表现为字段已解析却未写入记录，且不会报错。
 */
export interface TreeFieldBag {
  /**
   * 派单标题（`TITLE:` 行）。
   *
   * 不是树字段，但归属规则与树字段相同（跟着最近的 `DO:`），且要与 ATT / PARENT 一起
   * 从解析结果传递到指令记录，所以放在同一个包里，由 {@link treeDirectiveFields} 统一带出。
   * 优先级高于正文摘要：摘要判断不出哪一段是任务本体。
   */
  title?: string;
  /**
   * 本派单验收判据（`ACCEPTANCE:` 行）。
   *
   * 与标题同属“跟着最近的 `DO:`”的一组，但该项描述的是本派单如何算完成，
   * 随派单下发后既是工作进程自检的规则，也是调度层打回或放行的依据。
   */
  acceptance?: string;
  /**
   * 后续动作（`NEXT:` 行）。目前只认 `review`：派单通过后先复核整批目标是否有缺口。
   * 不写时按常规收尾，字段留空。
   */
  next?: string;
  parent?: string;
  parentReason?: string;
  after?: string[];
  group?: string;
  // 接替声明（`SUPERSEDE:` 行）原话。建单时换算成记录 id 并校验同组。
  supersede?: string;
  insert?: InsertRef;
  insertMode?: "halt" | "keep" | "drop";
}


/**
 * 批量追加的从属行：`TARGETS` / `STATUS` / `SCOPE` / `WHY`。
 *
 * 归属规则与 `ATT` / `TITLE` 相同：写在哪个 `DO:` 之后就属于那一处。
 * 只解析、不校验：取值合法性、编号是否存在、依据能否对上，均由 `AmendTargetRules`
 * 在写指令前统一判定，解析层不做语义判断。
 */
export interface AmendBatchBag {
  // 目标清单原话（每个目标一项，未归一）。空表示未写这一行。
  targets?: string[];
  // 状态条件原话：`未结束` / `已结束` / `全部`。
  status?: string;
  // 范围原话，只留档与复核，不参与取数。
  scope?: string;
  // 每个目标的命中依据原话。
  why?: string;
  // 用户是否要求已结束的派单重新运行。模型读原话后作答（`RERUN:` 行）；未写表示未判断，
  // 调用方按“未要求”处理——已结束的派单被误重开会拉起一个本不该存在的进程。
  rerun?: boolean;
}


// 一个动作块：`DO:` 行及其后的 `ATT:` 行与树字段；一条消息派多个派单时，每个派单各自带附件与结构。
export interface ParsedAction extends TreeFieldBag, AmendBatchBag {
  action: string;
  arg: string;
  /**
   * 本派单附带哪几张图（编号，1 起）。
   *
   * - `undefined`：未写 ATT 行
   * - `[]`：明确不带
   * - `[1,3]`：只带这几张
   */
  shots?: number[];
  /**
   * 本派单推翻的旧规则（`REVOKE:` 行）。
   *
   * 由调用方写入派单正文：工作进程与验收据此判定本次是有意推翻，不按两套并存处理。
   * 本行不进入回复正文。
   */
  revoke?: string;
}


export interface ParsedReply {
  // 气泡正文，已剔除标记行
  reply: string;
  // 工作进程会话里的待办（`ACTION:` 行）
  want: string;
  /** 第一个动作（兼容单动作调用点）。多动作时用 {@link acts}。 */
  act: { action: string; arg: string } | null;
  // 全部动作，按出现顺序保留；一条消息中的多件事各自单独成单，不合并。
  acts: ParsedAction[];
  /**
   * 模型写的标题（`TITLE:` 行）。undefined 表示未写，建单时按正文摘要回退。
   * 多动作时每单的标题在 `acts` 里，本处只保留单动作消息的那一份。
   */
  title?: string;
  /**
   * 模型写的依赖编号（`AFTER:` 行）。undefined 表示未写（无依赖）。
   * 只有 `DO: dispatch` 使用该字段：建单时翻译成记录上的 `after` 字段。
   */
  after?: string[];
  /**
   * 模型写的父节点（`PARENT:` 行）：编号 / id 或 `none`。
   * `undefined` 与 `none` 同义；`none` 解析时不落字段，故不会出现 `""`。
   */
  parent?: string;
  // 本派单验收判据（`ACCEPTANCE:` 行）。未写时审查退回通用规则。
  acceptance?: string;
  // 挂父节点的理由（`PARENT_REASON:` 行）。写了 `parent` 却未填写该理由，建单会被拒。
  parentReason?: string;
  // 分组声明（`GROUP:` 行）原话：`new <标题>` / `#G1`。由调用方解析并落成结构。
  group?: string;
  /**
   * 接替声明（`SUPERSEDE:` 行）原话：顶替目标的编号或派单 id。
   *
   * 建单时换算成记录 id 并校验同组、目标已了结；判定时与被接替事项合并为同一事项。
   */
  supersede?: string;
  // 插入声明（`INSERT:` 行）：将本派单插到锚点之前或之后。
  insert?: InsertRef;
  // 进行中处置（`INSERT_MODE:` 行）：`halt` 退回重做 / `keep` 不中断 / `drop` 作废。
  insertMode?: "halt" | "keep" | "drop";
  /**
   * 模型挑的截图编号（1 起，对应提示词里【可用截图】的编号）。
   * `undefined`：未写 ATT 行，使用本条消息自带的图片；`[]`：明确不带；`[1,3]`：只带这几张。
   */
  shots?: number[];
}


// 解析过程中的累积状态：逐行往里写，收尾时统一组装。
interface ReplyState {
  want: string;
  acts: ParsedAction[];
  // 出现在首个 `DO:` 之前的 `ATT:`，归入随后第一个派单。
  leadShots: number[] | undefined;
  // 出现在首个 `DO:` 之前的 `REVOKE:`，归入随后第一个派单。
  leadRevoke: string | undefined;
  // 是否出现 `ATT:` 行，用于区分未写与明确不带。
  attSeen: boolean;
  lead: TreeFieldBag;
  leadAmend: AmendBatchBag;
  kept: string[];
}

export class ParseReplyService {
  private static instance: ParseReplyService | null = null;

  static of(): ParseReplyService {
    return (ParseReplyService.instance ??= new ParseReplyService());
  }

  /**
   * 解析模型回复：动作行、树字段、附件与正文各归各位。
   *
   * 解析只做归属与切分，不做合法性判定：`TARGETS: all` 这类写法必须原样留到校验层，
   * 在此处过滤会被视为“未写清单”而走单张路径。
   */
  parseReply(raw: string): ParsedReply {
    const st: ReplyState = {
      want: "",
      acts: [],
      leadShots: undefined,
      leadRevoke: undefined,
      attSeen: false,
      lead: {},
      leadAmend: {},
      kept: [],
    };
    for (const line of raw.split(/\r?\n/)) {
      const doM = DO_LINE.exec(line);
      if (doM) {
        ParseReplyService.of().startAction(st, doM);
        continue;
      }
      if (ParseReplyService.of().takeAmendLine(st, line) || ParseReplyService.of().takeRevokeAttLine(st, line)) continue;
      if (ParseReplyService.of().takeTreeLine(st, line) || ParseReplyService.of().takeTitleInsertLine(st, line)) continue;
      ParseReplyService.of().takeBodyLine(st, line);
    }
    return ParseReplyService.of().replyOf(st);
  }

  // 树字段归属：写在哪个 `DO:` 之后就属于哪个派单，尚无 `DO:` 时先存起来归入随后第一个派单。
  private treeBagOf(st: ReplyState): TreeFieldBag {
    return (st.acts[st.acts.length - 1] as TreeFieldBag | undefined) ?? st.lead;
  }

  // 批量追加四行的归属：与树字段同一套规则，尚无 `DO:` 时先存起来归入第一处。
  private amendBagOf(st: ReplyState): AmendBatchBag {
    return (st.acts[st.acts.length - 1] as AmendBatchBag | undefined) ?? st.leadAmend;
  }

  // 起一个派单：将前面积累的 `ATT` / `REVOKE` / 树字段与批量追加字段并入目标派单。
  private startAction(st: ReplyState, doM: RegExpExecArray): void {
    const block: ParsedAction = {
      action: String(doM[1]).toLowerCase(),
      arg: String(doM[2] ?? "").trim(),
    };
    if (st.leadShots) {
      block.shots = st.leadShots;
      st.leadShots = undefined;
    }
    if (st.leadRevoke) {
      block.revoke = st.leadRevoke;
      st.leadRevoke = undefined;
    }
    // 写在首个 `DO:` 之前的树字段，归入本派单。
    if (Object.keys(st.lead).length > 0) {
      Object.assign(block, st.lead);
      for (const k of Object.keys(st.lead) as (keyof TreeFieldBag)[]) delete st.lead[k];
    }
    if (Object.keys(st.leadAmend).length > 0) {
      Object.assign(block, st.leadAmend);
      for (const k of Object.keys(st.leadAmend) as (keyof AmendBatchBag)[]) delete st.leadAmend[k];
    }
    st.acts.push(block);
  }

  // 批量追加的五项（TARGETS / STATUS / SCOPE / WHY / RERUN）；不匹配返回 false，转入下一段判定。
  private takeAmendLine(st: ReplyState, line: string): boolean {
    const targetsM = TARGETS_LINE.exec(line);
    if (targetsM) {
      const t = String(targetsM[1] ?? "").trim();
      /*
       * 原样拆分，不做归一：`all` 这类写法必须留到校验层判为不合法，
       * 解析层若在这里过滤掉，非法清单会被视为“未写清单”而走单张路径。
       */
      const picks = t.split(/[,，、;；\s]+/).map((x) => x.trim()).filter(Boolean);
      if (picks.length > 0) ParseReplyService.of().amendBagOf(st).targets = picks;
      return true;
    }
    const statusM = STATUS_LINE.exec(line);
    if (statusM) {
      const t = String(statusM[1] ?? "").trim();
      if (t) ParseReplyService.of().amendBagOf(st).status = t;
      return true;
    }
    const scopeM = SCOPE_LINE.exec(line);
    if (scopeM) {
      const t = String(scopeM[1] ?? "").trim();
      if (t) ParseReplyService.of().amendBagOf(st).scope = t;
      return true;
    }
    const whyM = WHY_LINE.exec(line);
    if (whyM) {
      const t = String(whyM[1] ?? "").trim();
      if (t) ParseReplyService.of().amendBagOf(st).why = t;
      return true;
    }
    const rerunM = RERUN_LINE.exec(line);
    if (rerunM) {
      const t = String(rerunM[1] ?? "").trim().toLowerCase();
      // 只认是/否：无法识别时按未判断处理，转入“未要求”的默认路径。
      if ((RERUN_YES as readonly string[]).includes(t)) ParseReplyService.of().amendBagOf(st).rerun = true;
      else if ((RERUN_NO as readonly string[]).includes(t)) ParseReplyService.of().amendBagOf(st).rerun = false;
      return true;
    }
    return false;
  }

  // `REVOKE` 与 `ATT`：两者均挂到最近的 `DO:`，尚无时留给随后第一个派单。
  private takeRevokeAttLine(st: ReplyState, line: string): boolean {
    const revM = REVOKE_LINE.exec(line);
    if (revM) {
      const why = String(revM[1] ?? "").trim();
      if (why && !NONE_ONLY.test(why)) {
        const cur = st.acts[st.acts.length - 1];
        if (cur) cur.revoke = why;
        else st.leadRevoke = why;
      }
      return true;
    }
    const attM = ATT_LINE.exec(line);
    if (attM) {
      const picked = AttShotsService.of().parseShots(String(attM[1] ?? ""));
      if (picked) {
        st.attSeen = true;
        const cur = st.acts[st.acts.length - 1];
        if (cur) cur.shots = picked;
        else st.leadShots = picked;
      }
      return true;
    }
    return false;
  }

  // 树字段（ACCEPTANCE / PARENT / AFTER / GROUP / SUPERSEDE）：挂到最近的 `DO:`。
  private takeTreeLine(st: ReplyState, line: string): boolean {
    const accM = ACCEPTANCE_LINE.exec(line);
    if (accM) {
      const t = String(accM[1] ?? "").trim();
      if (t && !NONE_OR_NO.test(t)) ParseReplyService.of().treeBagOf(st).acceptance = t;
      return true;
    }
    // 理由行先于父节点行判定，避免前缀规则误匹配。
    const prM = PARENT_REASON_LINE.exec(line);
    if (prM) {
      const why = String(prM[1] ?? "").trim();
      if (why && !NONE_ONLY.test(why)) ParseReplyService.of().treeBagOf(st).parentReason = why;
      return true;
    }
    const parM = PARENT_LINE.exec(line);
    if (parM) {
      const t = String(parM[1] ?? "").trim();
      // `PARENT: none` 等价于未写，不落字段。
      if (t && !NONE_OR_NO.test(t)) ParseReplyService.of().treeBagOf(st).parent = t;
      return true;
    }
    const afterM = AFTER_LINE.exec(line);
    if (afterM) {
      const t = String(afterM[1] ?? "").trim();
      // `AFTER: none` 等价于未写，不落字段。
      if (!NONE_ONLY.test(t)) {
        const refs = [
          ...new Set(
            t
              .split(/[\s,，、;；]+/)
              .map((x) => x.trim())
              .filter(Boolean),
          ),
        ];
        if (refs.length > 0) ParseReplyService.of().treeBagOf(st).after = refs;
      }
      return true;
    }
    const grpM = GROUP_LINE.exec(line);
    if (grpM) {
      const t = String(grpM[1] ?? "").trim();
      if (t && !NONE_OR_NO.test(t)) ParseReplyService.of().treeBagOf(st).group = t;
      return true;
    }
    const supM = SUPERSEDE_LINE.exec(line);
    if (supM) {
      const t = String(supM[1] ?? "").trim();
      if (t && !NONE_OR_NO.test(t)) ParseReplyService.of().treeBagOf(st).supersede = t;
      return true;
    }
    return false;
  }

  // 标题与插入声明（TITLE / INSERT / INSERT_MODE）：与树字段同一套归属，写到哪个 `DO:` 之后属于哪个派单。
  private takeTitleInsertLine(st: ReplyState, line: string): boolean {
    // 标题行与 ATT / PARENT 同一套归属：写到哪个 `DO:` 之后，就属于哪个派单。
    const titleM = TITLE_LINE.exec(line);
    if (titleM) {
      const t = String(titleM[1] ?? "").trim();
      if (t && !NONE_ONLY.test(t)) ParseReplyService.of().treeBagOf(st).title = t;
      return true;
    }
    // 后续动作：`NEXT: none` 等价于未写，不落字段。
    const nextM = NEXT_LINE.exec(line);
    if (nextM) {
      const t = String(nextM[1] ?? "").trim();
      if (t && !NONE_ONLY.test(t)) ParseReplyService.of().treeBagOf(st).next = t;
      return true;
    }
    const insM = INSERT_LINE.exec(line);
    if (insM) {
      const parsed = TreeLinesService.of().parseInsert(String(insM[1] ?? ""));
      if (parsed) ParseReplyService.of().treeBagOf(st).insert = parsed;
      return true;
    }
    const modeM = INSERT_MODE_LINE.exec(line);
    if (modeM) {
      const m = TreeLinesService.of().parseInsertMode(String(modeM[1] ?? ""));
      if (m) ParseReplyService.of().treeBagOf(st).insertMode = m;
      return true;
    }
    return false;
  }

  // 正文与 `ACTION:` 要求：`ACTION:` 可出现在行中，按位置切分，前段留作正文。
  private takeBodyLine(st: ReplyState, line: string): void {
    // `ACTION:` 可出现在行中而非仅行首：按位置切分，前段留作正文，后段作为要求。
    const at = line.search(/ACTION:/i);
    if (at < 0) {
      st.kept.push(line);
      return;
    }
    const before = line.slice(0, at).trim();
    const after = line.slice(at).replace(/^ACTION:\s*/i, "").trim();
    if (before) st.kept.push(before);
    if (after) st.want = after;
  }

  // 收尾组装：顶层树字段只为单动作消息保留，多动作时各单字段在 `acts` 里。
  private replyOf(st: ReplyState): ParsedReply {
    /*
     * 顶层树字段只为单动作消息保留（兼容既有调用点）。多动作时每单的树字段在 `st.acts` 里，
     * 由调用方逐条取用。顶层若给一份不分归属的值，会让人误以为整条消息共用同一棵树边。
     */
    const multi = st.acts.length > 1;
    const first = st.acts[0];
    const firstShots = first?.shots;
    const solo: TreeFieldBag = multi ? {} : (first ?? st.lead);
    return {
      reply: st.kept.join("\n").trim(),
      want: st.want.replace(LEGACY_VERB, "").trim(),
      act: first ? {action: first.action, arg: first.arg} : null,
      acts: st.acts,
      // `shots` 为兼容字段：单动作时取首单的 ATT；未写 ATT 由调用方按消息自带图处理。
      ...(st.attSeen ? {shots: firstShots ?? st.leadShots ?? []} : {}),
      ...(solo.title ? {title: solo.title} : {}),
      ...(solo.acceptance ? {acceptance: solo.acceptance} : {}),
      ...(solo.after ? {after: solo.after} : {}),
      ...(solo.parent ? {parent: solo.parent} : {}),
      ...(solo.parentReason ? {parentReason: solo.parentReason} : {}),
      ...(solo.group ? {group: solo.group} : {}),
      ...(solo.supersede ? {supersede: solo.supersede} : {}),
      ...(solo.insert ? {insert: solo.insert} : {}),
      ...(solo.insertMode ? {insertMode: solo.insertMode} : {}),
    };
  }

  /**
   * 将解析出的树字段转成指令记录字段。
   *
   * 一处决定解析结果中哪些字段写入指令记录：`parent` / `after` / `group` / `insert` 各自
   * 有对应的记录字段名。分散在调用方拼接会导致字段已解析却未传递，且不会报错。
   */
  treeDirectiveFields(p: TreeFieldBag): {
    title?: string;
    acceptance?: string;
    next?: string;
    parent?: string;
    parent_reason?: string;
    after?: string[];
    group?: string;
    supersede?: string;
    insert?: string;
    insert_mode?: "halt" | "keep" | "drop";
  } {
    return {
      ...(p.title ? {title: p.title} : {}),
      ...(p.acceptance ? {acceptance: p.acceptance} : {}),
      ...(p.next ? {next: p.next} : {}),
      ...(p.parent ? {parent: p.parent} : {}),
      ...(p.parentReason ? {parent_reason: p.parentReason} : {}),
      ...(p.after ? {after: p.after} : {}),
      ...(p.group ? {group: p.group} : {}),
      ...(p.supersede ? {supersede: p.supersede} : {}),
      ...(p.insert ? {insert: `${p.insert.where} ${p.insert.anchor}${p.insert.now ? " now" : ""}`} : {}),
      ...(p.insertMode ? {insert_mode: p.insertMode} : {}),
    };
  }
}
