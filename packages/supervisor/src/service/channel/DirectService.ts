/**
 * 监工调度指令通道（`.capitalist/ledger/supervisor-direct.jsonl`）。与 `direct.jsonl` 是两条独立通道：
 * 后者承载派单内容，前者承载调度动作，合并会导致动作与内容互相误判。
 * 只接受允许的动作，未知动作落已消费的拒绝记录；本模块只写不执行，状态变更由 `TickService` 的调度轮次完成，写入来源由调用方校验。
 */

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {LedgerModel} from "../../model/record/LedgerModel";
import {DirLockModel} from "../../model/record/DirLockModel";
import {ledger as ledgerLoc} from "../../model/record/PathLayoutModel";
import {MsgIdModel} from "../../model/message/MsgIdModel";
import {TasksModel} from "../../model/record/TasksModel";
import {GroupOpsModel} from "../../model/dispatch/GroupOpsModel";
import {RECEIPTS} from "../loop/actions/ReceiptsService";
import {TreeLinesService} from "./TreeLinesService";


/**
 * 允许的动作，顺序即界面快捷清单顺序。`dispatch` 当场建单并插到队首；
 * `instruct` 已废弃，因看板与 `InstructAction` 仍引用而保留。
 */
export const CAPITALIST_ACTIONS = [
  "pause",
  // 提问待答期间按任务暂停：`DO: pause-tasks #72 #75` 或 `DO: pause-tasks all`。
  "pause-tasks",
  "resume",
  "set-next",
  "dispatch",
  "amend",
  "diagnose",
  "fix",
  "reload",
  "concurrency",
  // 旧名，与 redo 同一实现。只为兼容旧记录与旧看板下发的显式动作而保留，提示词不再列出。
  "retry",
  // 重开已结束的派单：按任务号定位，派单号只是历史（`DO: redo #03`）。
  "redo",
  // 置顶并抢占槽位：`DO: promote #03`。
  "promote",
  // 插到排队队首，不抢占槽位；与 promote 的立即执行不同。
  "queue",
  // 单个恢复：只解除这一个派单的暂停，不解除全局暂停（`DO: wake #03`）。
  "wake",
  // 作废一个派单：结束对应派单、结束进程且不再重派（`DO: cancel #65`）。
  "cancel",
  "ask",
  "instruct",
  // 手动重建历史摘要：`DO: rebuild <lane> <gen>` 或 `DO: rebuild all`。
  "rebuild",
] as const;


export type CommandAction = (typeof CAPITALIST_ACTIONS)[number];


// 一次指令执行的结果，写入记录的 `result` 字段供界面回显。
export interface SupervisorResult {
  ok: boolean;
  // 被拒原因；成功时为空串
  reason: string;
  // 成功时的界面回显文本（例如“已重派 supervisor-entry”）
  detail: string;
  /**
   * 目标派单 id：`dispatch` 并入既有派单或 `amend` 追加时指向实际对应的派单，界面据此显示任务编号。
   * 被拒或新建单时不存在。
   */
  dispatch?: string;
}


// 一条调度指令记录。
export interface SupervisorDirective {
  id: string;
  at: string;
  at_ts: number;
  // 指令原文（自然语言或快捷清单的命令行）
  text: string;
  action: CommandAction | "";
  arg: string;
  /**
   * 派单标题（`TITLE:` 行），仅 `dispatch` 消费，建单时写入记录 `title` 字段。
   *
   * 标题由派单方给出，不从正文摘要推测。缺字段的记录按未写处理，建单时使用摘要作为默认值。
   */
  title?: string;
  /**
   * 本派单验收判据（`ACCEPTANCE:` 行），仅 `dispatch` 消费，建单时写入记录 `acceptance` 字段。
   *
   * 随派单下发给工作进程，也是调度层判断报告能否结束的依据。未写时按通用规则审。
   */
  acceptance?: string;
  // 后续动作（`NEXT:` 行）：派单通过后先做的事，目前只认 `review`。
  next?: string;
  /**
   * 指令来源消息标识与组单时选中的附件。`dispatch` 造单优先用 `atts`；
   * `msg_id` 仅在无 `atts` 时用于回查该消息的附件。
   */
  msg_id?: string;
  atts?: string[];
  /**
   * 指令来源：`user` 为界面或命令行下发，`capitalist` 为监工对话层生成。
   * 缺字段的记录按 `user` 处理。
   */
  via?: "user" | "capitalist";
  // skip 这类危险动作的二次确认标记
  confirm?: boolean;
  /**
   * 父派单（`PARENT:` 行），仅 `dispatch` 消费，建单时写入记录 `parent` 字段。
   * `parent` 为树边，`after` 为多前置屏障；顺序判定与校验在 `SupersedeService` 建单时执行。
   */
  parent?: string;
  // 挂父节点的理由（`PARENT_REASON:` 行）。写了 `parent` 就必须填写该理由，否则建单被拒。
  parent_reason?: string;
  /**
   * 前置派单（`AFTER:` 行），建单时写入记录 `after` 字段。
   * 新派单优先用 `PARENT:`，`AFTER:` 仍兼容。
   */
  after?: string[];
  /**
   * 分组声明（`GROUP:` 行），仅 `dispatch` 消费。
   *
   * 保存解析后的结构（`mode: new` 带标题、`mode: join` 带归一后的组号），不存模型原话：
   * 建单时若再解析一次原话，就会出现“回显 #G01、实际挂 G1”这类两处规则。
   * 注：`GROUP: none` 等价于未写，不落字段。
   */
  group?: { mode: "new"; title: string } | { mode: "join"; id: string };

  /**
   * 接替声明（`SUPERSEDE:` 行）原话，仅 `dispatch` 消费。
   *
   * 存原话而不在此换算：换算要用记录与组索引，属于建单校验，放在 `SupersedeService` 一处完成。
   */
  supersede?: string;
  /**
   * 插入声明（`INSERT:` 行），仅 `dispatch` 消费：将本派单插到锚点之前或之后。
   * `now` 表示建单后立即执行，建单与置顶在同一事务里完成。
   */
  insert?: { where: "before" | "after"; anchor: string; now: boolean };

  // 进行中处置（`INSERT_MODE:` 行）：`halt` 退回重做 / `keep` 不中断 / `drop` 作废。
  insert_mode?: "halt" | "keep" | "drop";
  // 目标会话（`capitalist say --thread` 写入的记录）：回显归位到该工作进程会话，不进入监工流。
  thread?: string;
  /**
   * 指令作用的目标派单 id，仅 `amend` 使用：追加内容必须落在具体派单上。
   * 未指定时该条被拒绝，其余动作忽略。
   *
   * 批量追加（带 `batch_id`）时仍必填：只按分片 / 派生链投递的记录会发给同片所有单，
   * 此为“广播”的来源；投递与执行两步均对缺失 `target` 的批量记录按损坏处理。
   */
  target?: string;
  /**
   * 批量追加的批次标识（取触发该批次的用户消息编号）。
   *
   * 同一处追加展开成 N 条记录，共享该标识；回滚按 `batch_id` 一次丢弃，不逐条找。
   * 单张追加不带该字段，行为与该字段引入前一致。
   */
  batch_id?: string;
  // 目标在本条消息投递序列里的序号（从 1 起，按最终目标顺序连续）。
  batch_seq?: number;
  /**
   * 批量追加是否获准重开已结束的目标单。
   *
   * 由解析层的 `STATUS` 与用户是否明确要求重新运行决定：为真时动作处理先 `reopenSettledDispatch`
   * 再投递；单张追加不带该字段，仍按现状“目标已结束即重开”。
   */
  reopen?: boolean;
  // 范围原话（`SCOPE:` 行），只留档与复核，不参与取数。
  scope?: string;
  // 目标命中依据原话（`WHY:` 行），留档供回查落到该派单的理由。
  why?: string;
  // 补救链：本条是为哪条被拒指令补的，以及这是第几次补救。达到上限后停止自动补救并交由用户处理。
  recover_of?: string;
  recover_n?: number;
  consumed: boolean;
  consumed_at?: string;
  /**
   * 用户撤回时刻。撤回是单向标记：未消费的指令当场结案，已消费的由调用方作废该指令建出的派单。
   * 保留原记录，答复与界面按记录显示“已撤回”，不删行。
   */
  revoked_at?: string;
  revoked_by?: string;
  result?: SupervisorResult;
}


// 指令入参：正文或显式动作二选一，其余字段按动作类型可选。
export interface SupervisorDirectiveInput {
  text?: string;
  action?: string;
  arg?: string;
  confirm?: boolean;
  via?: "user" | "capitalist";
  // 指令对应的消息标识与附件，随指令一并保存。
  msg_id?: string;
  atts?: string[];
  // 作用在哪个派单上（只有 amend 用）。
  target?: string;
  // 派单标题（只有 dispatch 用，来自 `TITLE:` 行）。超长与空值在建单逻辑统一处理。
  title?: string;
  // 验收判据（只有 dispatch 用，来自 `ACCEPTANCE:` 行）。
  acceptance?: string;
  // 后续动作（只有 dispatch 用，来自 `NEXT:` 行）。
  next?: string;
  // 前置派单编号 / id（只有 dispatch 用，来自 `AFTER:` 行）。
  after?: string[];
  // 父派单编号 / id 与挂边理由（只有 dispatch 用，来自 `PARENT:` / `PARENT_REASON:` 行）。
  parent?: string;
  parent_reason?: string;
  // 分组声明原话（只有 dispatch 用，来自 `GROUP:` 行）。
  group?: string;
  // 接替声明原话（只有 dispatch 用，来自 `SUPERSEDE:` 行）。
  supersede?: string;
  // 插入声明原话（只有 dispatch 用，来自 `INSERT:` / `INSERT_MODE:` 行）。
  insert?: string;
  insert_mode?: string;
  // 批量追加的批次与序号（只有 amend 用）；单张追加不传。
  batch_id?: string;
  batch_seq?: number;
  // 批量追加是否获准重开已结束目标单（只有 amend 用）。
  reopen?: boolean;
  // 范围与命中依据原话（只有批量 amend 用），留档供回查。
  scope?: string;
  why?: string;
  // 补救链：本条的来源指令与第几次补救，由 `DirectiveRecoveryService` 写入。
  recover_of?: string;
  recover_n?: number;

}

export class DirectService {
  private static instance: DirectService | null = null;

  static of(): DirectService {
    return (DirectService.instance ??= new DirectService());
  }

  // 通道文件的绝对路径。
  supervisorDirectPath(root: string): string {
    return ledgerLoc.supervisorDirect(root);
  }

  private newId(target: string, fromUser: boolean): string {
    /*
     * 方向段按发起方取，不按记录类型取。
     *
     * 这条记录存的是调度指令，但其中一部分是用户在界面上说的话（`via` 默认或 `user`）。
     * 上述记录在界面上以“我：”气泡呈现，身份须采用用户消息编号（`U2S`）；若按指令性质一律记为 `S`，气泡会显示为用户消息却带监工方向标记，引用条中的编号也随之出错。监工对话层自行生成的指令才使用 `S2W`，因为该记录内容是发给工作进程的。
     */
    const no = TasksModel.of().taskNoOfDispatchId(String(target ?? "")) || "S0";
    return MsgIdModel.of().msgId(
      no,
      fromUser
        ? MsgIdModel.of().userMsgDirectionOf("supervisor")
        : MsgIdModel.of().directionOf("supervisor", "worker"),
    );
  }

  /**
   * 将自然语言解析成允许的动作。仅按首词与参数切分，不推断意图；
   * 认不出即返回未知动作，避免误解析触发动作。
   */
  parseSupervisorCommand(text: string): { action: CommandAction; arg: string; confirm: boolean } | {
    error: string
  } {
    const raw = String(text ?? "").trim();
    if (!raw) return {error: "指令为空"};
    const m = /^(\S+)\s*([\s\S]*)$/.exec(raw);
    const head = (m?.[1] ?? "").toLowerCase().replace(/[：:]$/, "");
    let rest = (m?.[2] ?? "").trim().replace(/^[：:]\s*/, "");

    const pick = (): CommandAction | null => {
      if (/^(pause|暂停|暂停派单)$/.test(head)) return "pause";
      // “继续”不并入 resume：该表述可能指向其他任务，并入后会使对话层自行启动派单。
      if (/^(resume|恢复|恢复派单)$/.test(head)) return "resume";
      if (/^(set-next|setnext|next|下一步|设置下一步)$/.test(head)) return "set-next";
      if (/^(amend|追加|补充|更正|改口)$/.test(head)) return "amend";
      if (/^(concurrency|parallel|并行|并行度)$/.test(head)) return "concurrency";
      // 允许动作名带“任务 / 单”后缀：界面与对话里常见“重派任务 #02”“重开该派单”。
      // 重派只有一个语义（按任务号重开），`retry` 只是 `redo` 的旧名，不再单独解析出一个动作。
      if (/^(retry|redo|重派|重试|重开|返工|重新执行|重新跑|再来一遍)(任务|单)?$/.test(head)) return "redo";
      if (/^(queue|插队|排前面|排到前面|插到前面)$/.test(head)) return "queue";
      if (/^(skip|跳过)$/.test(head)) return null;
      if (/^(diagnose|诊断|自查|排查|查因)$/.test(head)) return "diagnose";
      if (/^(fix|修复|自我修复|修卡点|自修复)$/.test(head)) return "fix";
      if (/^(ask|问|询问|提问)$/.test(head)) return "ask";
      // `instruct` 为兼容看板仍在下发的 `action:"instruct"` 而保留。
      if (/^(instruct|自然语言|照办|照我说的)$/.test(head)) return "instruct";
      return null;
    };
    const action = pick();

    if (!action) {
      /*
       * 看板可能下发不带动作名的自然语言，整句中文按自然语言调度处理。
       * 判据为含中文且长度 ≥ 6；短命令仍走拒绝路径，避免拼写错误被误判。
       */
      const looksChinese = /[\u4e00-\u9fa5]/.test(raw) && raw.length >= 6;
      if (looksChinese) return {action: "instruct" as CommandAction, arg: raw, confirm: false};
      return {
        error: `未知动作“${head || raw}”：请改用支持的指令，可用动作见界面快捷清单`,
      };
    }

    // 二次确认可写在参数末尾（confirm / 确认）；快捷清单使用显式字段。
    let confirm = false;
    if (/(^|\s)(confirm|确认)\s*$/i.test(rest)) {
      confirm = true;
      rest = rest.replace(/(^|\s)(confirm|确认)\s*$/i, "").trim();
    }

    if ((action === "set-next" || action === "redo") && !rest) {
      return {error: RECEIPTS.redo.reject.missingNo};
    }
    if (action === "amend" && !rest) {
      return {error: "amend 缺少内容：写成 amend <补充或更正的要求>"};
    }
    if ((action === "diagnose" || action === "fix") && !rest) {
      return {
        error:
          `${action} 缺少内容：写成 ${action} <受阻原因>。` +
          "diagnose 只诊断不修改，fix 诊断后直接修复。",
      };
    }
    if (action === "instruct" && !rest) {
      return {error: "请写明要执行的操作，例如“将 UI 相关的任务均停掉”"};
    }
    if (action === "ask" && !rest) {
      return {error: "ask 缺少问题：写成 ask <一句话>"};
    }
    return {action, arg: rest, confirm};
  }

  /**
   * 追加一条调度指令。显式 `action` 先校验是否为允许的动作，未知动作报错且不落盘；
   * 仅给 `text` 时按自然语言解析，未知动作落已消费的拒绝记录供界面回显。
   */
  // 指令动作的来路：调用方显式给了动作名就直接用，否则从正文里解析。
  private resolveActionOf(
    text: string,
    explicit: string,
    arg: string,
    confirm: boolean,
  ): { action: CommandAction | ""; arg: string; confirm: boolean; rejected: string | null } {
    if (explicit) {
      if (!(CAPITALIST_ACTIONS as readonly string[]).includes(explicit)) {
        return {action: "", arg, confirm, rejected: `未知动作“${explicit}”：请改用支持的指令，可用动作见界面快捷清单`};
      }
      return {action: explicit as CommandAction, arg, confirm, rejected: null};
    }
    const parsed = DirectService.of().parseSupervisorCommand(text);
    if ("error" in parsed) return {action: "", arg, confirm, rejected: parsed.error};
    return {action: parsed.action, arg: parsed.arg, confirm: confirm || parsed.confirm, rejected: null};
  }

  // 指令记录的固定字段：编号、时间、正文、动作。来源与消息号随后补。
  private baseDirectiveOf(input: SupervisorDirectiveInput, action: CommandAction | "", arg: string, text: string): SupervisorDirective {
    const rec: SupervisorDirective = {
      /*
       * `dispatch` 建新单时派单号尚未生成，消息号的任务号段取占位 `S0`。
       * 此处的 `target` 仅表示会话上下文中的派单，不得据此反解旧任务号，
       * 否则会出现“消息号 #15、派单号 #16-1”的错位。
       * 其余动作（如 `amend`、`redo`）的目标派单不变，任务号段仍由 `target` 反解。
       */
      id: DirectService.of().newId(
        action === "dispatch" ? "" : String(input.target ?? ""),
        String(input.via ?? "") !== "capitalist",
      ),
      at: new Date().toISOString(),
      at_ts: Date.now() / 1000,
      text: text || [action, arg].filter(Boolean).join(" "),
      action,
      arg,
      consumed: false,
    };
    // 来源标记用于回显时区分监工对话层下发的指令。
    if (input.via === "capitalist" || input.via === "user") rec.via = input.via;
    /*
     * 附件只取调用方传入，不从 `arg` 提取历史路径。
     * 空数组表示明确无附件，读取方不补。
     */
    if (input.msg_id) rec.msg_id = String(input.msg_id);
    if (input.target) rec.target = String(input.target);
    // 补救链随记录落盘：进程重启后仍能按次数停止补救，不依赖内存计数。
    if (input.recover_of) {
      rec.recover_of = String(input.recover_of);
      rec.recover_n = Math.max(0, Number(input.recover_n ?? 0));
    }
    return rec;
  }

  // 派单声明类字段：标题、验收、父节点、前置、分组、接替、插入。只存原文，校验留给建单逻辑。
  private applyDeclFields(rec: SupervisorDirective, input: SupervisorDirectiveInput): void {
    // 标题只存原文，长度与可用性由建单逻辑 `declaredTitle` 统一判定。
    const declared = String(input.title ?? "").trim();
    if (declared) rec.title = declared;
    // 验收判据只存原文：怎么写、够不够清楚由调度层判定，解析层不做语义裁剪。
    const acc = String(input.acceptance ?? "").trim();
    if (acc && !/^(none|no|无|-|—)$/i.test(acc)) rec.acceptance = acc;
    // 后续动作只认已实现的值；写错的值不留字段，避免建单后按未知动作执行。
    const next = String(input.next ?? "").trim();
    if (next === "review") rec.next = next;
    // `PARENT: none` 等价于未写，不落字段；`parent_reason` 单独保存，标出建立该树边的依据。
    const parentRef = String(input.parent ?? "").trim();
    if (parentRef && !/^(none|no|无|-|—)$/i.test(parentRef)) {
      rec.parent = parentRef;
      const why = String(input.parent_reason ?? "").trim();
      if (why) rec.parent_reason = why;
    }
    if (Array.isArray(input.after)) {
      rec.after = [...new Set(input.after.map((x) => String(x ?? "").trim()).filter(Boolean))];
    }
    // 分组：`new <标题>` 与 `#G1` 两种。无法识别的写法不落字段，建单时按未写处理并给出提示。
    if (input.group) {
      const spec = GroupOpsModel.of().parseGroupSpec(input.group);
      if (spec && spec.mode !== "none") rec.group = spec;
    }
    // 接替：只存原话，换算与校验在建单时完成，避免两处各解析一遍。
    const supRef = String(input.supersede ?? "").trim();
    if (supRef && !/^(none|no|无|-|—)$/i.test(supRef)) rec.supersede = supRef;
    // 插入：无法识别插入位置时不落字段，由建单逻辑按未写处理，避免将派单插到推测的层级。
    if (input.insert) {
      const ins = TreeLinesService.of().parseInsert(input.insert);
      if (ins) rec.insert = ins;
    }
    if (input.insert_mode) {
      const mode = TreeLinesService.of().parseInsertMode(input.insert_mode);
      if (mode) rec.insert_mode = mode;
    }
  }

  // 批量追加与附件字段：`reopen` 只在获准时写入真值，不写假值，旧读者不受影响。
  // 单条追加也可能获准重开已结束的派单，该结论原先只随批量记录保存，单条无对应入口，本判定不再限定批次。
  private applyBatchFields(rec: SupervisorDirective, input: SupervisorDirectiveInput): void {
    const batchId = String(input.batch_id ?? "").trim();
    if (batchId) rec.batch_id = batchId;
    const batchSeq = Number(input.batch_seq ?? 0);
    if (batchId && Number.isFinite(batchSeq) && batchSeq > 0) rec.batch_seq = Math.trunc(batchSeq);
    if (input.reopen === true) rec.reopen = true;
    const scope = String(input.scope ?? "").trim();
    if (batchId && scope) rec.scope = scope;
    const why = String(input.why ?? "").trim();
    if (batchId && why) rec.why = why;
    if (Array.isArray(input.atts)) {
      rec.atts = [...new Set(input.atts.map((p) => String(p ?? "").trim()).filter(Boolean))];
    }
  }

  /**
   * 拒绝答复由监工产生，发给用户看，方向 `S2U`；触发该答复的用户消息号记在 `msg_id`。
   * 复用 `rec.id` 会让拒绝答复与用户原话同号，引用答复时引用条显示用户方向号。
   */
  private recordRejection(root: string, rec: SupervisorDirective, rejected: string): void {
    // 未知动作标为已消费，循环不再执行，也不重试。
    rec.consumed = true;
    rec.consumed_at = new Date().toISOString();
    rec.result = {ok: false, reason: rejected, detail: ""};
    const triggerNo =
      [String(rec.msg_id ?? ""), String(rec.id ?? "")].find((x) => MsgIdModel.of().isUserMsgDirection(MsgIdModel.of().msgDirection(x))) || "";
    LedgerModel.of().recordEvent(root, "supervisor_cmd", {
      id: MsgIdModel.of().msgId(
        TasksModel.of().taskNoOfDispatchId(String(rec.target ?? "")) || "S0",
        MsgIdModel.of().replyDirectionOf("supervisor"),
      ),
      ...(triggerNo ? {msg_id: triggerNo} : {}),
      action: rec.action || "",
      arg: rec.arg,
      ok: false,
      reason: rejected,
      detail: "",
      text: rec.text.slice(0, 120),
    });
  }

  appendSupervisorDirective(
    root: string,
    input: SupervisorDirectiveInput,
  ): { ok: true; rec: SupervisorDirective } | { ok: false; error: string } {
    const text = String(input.text ?? "").trim();
    const explicit = String(input.action ?? "").trim();
    const resolved = DirectService.of().resolveActionOf(text, explicit, String(input.arg ?? "").trim(), input.confirm === true);
    if (!explicit && !text) return {ok: false, error: "指令为空"};
    if (text.length > 500) return {ok: false, error: "指令过长（上限 500 字）"};

    const rec = DirectService.of().baseDirectiveOf(input, resolved.action, resolved.arg, text);
    if (resolved.confirm) rec.confirm = true;
    DirectService.of().applyDeclFields(rec, input);
    DirectService.of().applyBatchFields(rec, input);
    if (resolved.rejected) DirectService.of().recordRejection(root, rec, resolved.rejected);
    // 消息已被撤回：后到的指令直接结案，不留给循环执行。
    const tomb = DirectService.of().revokedMsgIds(root);
    if (tomb.has(String(rec.msg_id ?? "")) || tomb.has(rec.id)) {
      rec.consumed = true;
      rec.consumed_at = new Date().toISOString();
      rec.revoked_at = rec.consumed_at;
      rec.revoked_by = "user";
      rec.result = {ok: false, reason: "用户撤回", detail: "指令已撤回，未派单"};
    }

    if (!JsonFileUtils.of().appendJsonl(DirectService.of().supervisorDirectPath(root), rec)) {
      return {ok: false, error: "指令写入失败：请检查任务目录是否可写"};
    }
    LedgerModel.of().recordEvent(root, "supervisor_direct_inject", {
      id: rec.id,
      action: rec.action || "(未知)",
      arg: rec.arg,
      text: rec.text.slice(0, 120),
      rejected: Boolean(resolved.rejected),
    });
    return {ok: true, rec};
  }

  /**
   * 撤回墓碑：撤回时即使尚无指令，也留一条“消息号已撤回”。
   * 撤回与监工建单之间有秒级间隙，落盘时按墓碑自查比前端再轮询一次可靠。
   */
  private revokedMsgPath(root: string): string {
    return DirectService.of().supervisorDirectPath(root).replace(/supervisor-direct\.jsonl$/, "revoked-msg.jsonl");
  }

  // 已撤回的消息号：界面按消息号将气泡尾标改为“已撤回”，包括尚无指令的瞬间。
  revokedMessageIds(root: string): Set<string> {
    return DirectService.of().revokedMsgIds(root);
  }

  private revokedMsgIds(root: string): Set<string> {
    const rows = JsonFileUtils.of().readJsonl<{ id?: string }>(DirectService.of().revokedMsgPath(root));
    return new Set(rows.map((r) => String(r.id ?? "")).filter(Boolean));
  }

  private recordRevokedMsg(root: string, msgId: string): void {
    const rows = DirectService.of().revokedMsgIds(root);
    if (rows.has(msgId)) return;
    JsonFileUtils.of().appendJsonl(DirectService.of().revokedMsgPath(root), {
      id: msgId,
      at: new Date().toISOString(),
      by: "user",
    });
  }

  // 读全部指令，跳过缺字段的脏记录。
  listSupervisorDirectives(root: string): SupervisorDirective[] {
    return JsonFileUtils.of().readJsonl<SupervisorDirective>(DirectService.of().supervisorDirectPath(root)).filter(
      (r) => r && typeof r.id === "string" && r.id.length > 0 && typeof r.at === "string",
    );
  }

  /**
   * 一条用户消息带出的指令：一条消息可能派生成多条，监工转发时写的是自己的编号（`S2W`），
   * 用 `msg_id` 指回用户消息。撤回与撤回入口的判定都按同一集合，两种身份均收。
   */
  directivesOfMessage(rows: readonly SupervisorDirective[], msgId: string): SupervisorDirective[] {
    return rows.filter((r) => r.id === msgId || r.msg_id === msgId);
  }

  /**
   * 撤回一条用户消息带出的全部指令。未消费的当场结案；已消费的只加标记，由调用方作废建出的单。
   * 读改写带锁。
   */
  revokeSupervisorDirectives(
    root: string,
    msgId: string,
  ): { ok: boolean; reason?: string; items?: Array<{ id: string; dispatch: string; already: boolean }> } {
    const file = DirectService.of().supervisorDirectPath(root);
    // 无文件时直接给“无记录”：空目录无法取得文件锁，会被误报为写失败。
    if (DirectService.of().listSupervisorDirectives(root).length === 0) {
      DirectService.of().recordRevokedMsg(root, msgId);
      return {ok: true, items: []};
    }
    const got = DirLockModel.of().withFileLock(file, () => {
      const rows = JsonFileUtils.of().readJsonl<SupervisorDirective>(file);
      const hits = DirectService.of().directivesOfMessage(rows, msgId);
      // 尚无指令不代表无法撤回：这条消息可能仍在对话轮次里，墓碑让后到的指令自行结案。
      if (!hits.length) return {ok: true, items: []};
      const at = new Date().toISOString();
      const items = hits.map((hit) => {
        const dispatch = String(hit.result?.dispatch ?? "").trim();
        const already = Boolean(hit.revoked_at);
        if (!already) {
          hit.revoked_at = at;
          hit.revoked_by = "user";
          if (hit.consumed !== true) {
            hit.consumed = true;
            hit.consumed_at = at;
            hit.result = {ok: false, reason: "用户撤回", detail: "指令已撤回，未派单"};
          }
        }
        return {id: hit.id, dispatch, already};
      });
      JsonFileUtils.of().writeJsonl(file, rows);
      return {ok: true, items};
    });
    if (!got.ok) return {ok: false, reason: "写指令记录失败（锁被占用），稍后重试"};
    DirectService.of().recordRevokedMsg(root, msgId);
    return got.value;
  }

  // 指令是否已被撤回。建单前后各查一次：撤回与建单撞在一起时，以盘上标记为准。
  isDirectiveRevoked(root: string, id: string): boolean {
    const row = DirectService.of().listSupervisorDirectives(root).find((r) => r.id === id);
    return Boolean(row?.revoked_at);
  }

  // 尚未被循环消费的指令，按写入顺序。
  pendingSupervisorDirectives(root: string): SupervisorDirective[] {
    return DirectService.of().listSupervisorDirectives(root).filter((r) => r.consumed !== true);
  }

  /**
   * 标记指令已消费并写入结果。读改写必须带锁：看板进程与监工循环并发写入，不加锁会丢失指令。
   * 获取锁失败返回 false，下一轮重试；同一轮调度内的去重由调用方按 id 负责。
   */
  markSupervisorDirective(root: string, id: string, result: SupervisorResult): boolean {
    const file = DirectService.of().supervisorDirectPath(root);
    const got = DirLockModel.of().withFileLock(file, () => {
      const rows = JsonFileUtils.of().readJsonl<SupervisorDirective>(file);
      let hit = false;
      for (const r of rows) {
        if (r.id !== id) continue;
        r.consumed = true;
        r.consumed_at = new Date().toISOString();
        r.result = result;
        hit = true;
      }
      if (hit) JsonFileUtils.of().writeJsonl(file, rows);
      return hit;
    });
    return got.ok ? got.value : false;
  }
}
