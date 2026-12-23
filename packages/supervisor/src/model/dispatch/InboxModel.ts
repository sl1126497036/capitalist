// 裁决收件箱（`.capitalist/inbox/qa.jsonl`）的读写规则。

import {readdirSync, readFileSync} from "node:fs";


import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {AskScopeRules} from "../../domain/ask/AskScopeRules";
import {MsgIdModel, SUPERVISOR_NO} from "../message/MsgIdModel";
import {TasksModel} from "../record/TasksModel";
import {inbox as inboxLoc} from "../record/PathLayoutModel";


// 裁决记录的文件名。只认这一个，其他文件一律不是记录。
export const INBOX_LEDGER = "qa.jsonl";


/**
 * 收件箱记录状态。
 *
 * 与派单状态同名不同义：问题行的 `open` 是“未裁决”，回答行的 `new` 是“刚写入”，
 * `answered` 表示提问已回填，`superseded` 表示回答已有新版本、旧版本不再采用。跨文件唯一来源，类型由此派生。
 */
export const INBOX_STATUS = Object.freeze({
  open: "open",
  answered: "answered",
  new: "new",
  superseded: "superseded",
} as const);


type InboxStatus = (typeof INBOX_STATUS)[keyof typeof INBOX_STATUS];


/**
 * 提问前复核的状态。
 *
 * 无归属问题登记后先挂起，监工确认仍需提问后再展示给用户；关联派单或分片的问题属于运行中的执行对象，不适用过期复核。
 */
export const INBOX_GATE = Object.freeze({
  pending: "pending",
  passed: "passed",
} as const);


// 一条通过校验的裁决记录。字段保持原样，只用类型收窄。
export interface InboxRecord extends Record<string, unknown> {
  id: string;
  type: "ask" | "answer";
  status: InboxStatus;
  text: string;
  // 提问前复核的状态；缺失表示尚未复核，旧记录与带归属的问题都没有该字段。
  gate?: "pending" | "passed";
  // 复核时间。
  gate_at?: string;
  // 供调度层使用的提问背景：复核时生成并落库，后续直接读取，不重复生成。
  background?: string;
  /**
   * 提问方式：自由作答、单选、确认。默认按自由作答处理（兼容旧记录）。
   * 界面据此选择弹窗形态，不从正文推断。
   */
  kind?: AskKind;
  // 单选可选项。`kind` 为 `choice` 时至少两项。
  options?: string[];
  // 单选时是否允许补充说明。
  allow_note?: boolean;
  // 该问题所属的派单，用于任务行标记与答复后恢复执行。
  dispatch?: string;
  // 该问题所属的分片；全局问题（整个任务根）留空。
  shard?: string;
  worker?: string;
  // 提问方：监工或工作进程。
  by?: "supervisor" | "worker";
  /**
   * 受理方：`supervisor` 表示先由监工处理，监工转交后才上面板给用户。
   *
   * 默认直接交由用户处理，兼容旧记录与监工自己提出的问题。
   */
  to?: AskTo;
  // 监工受理时间。已受理的问题不再重复判定，避免同一问题反复调用判定通道。
  intake_at?: string;
  // 转交用户时监工给出的判断，追加在背景里一并展示；监工自己提出的问题不带该字段。
  escalated_why?: string;
  /**
   * 提问时监工决定一并暂停的任务号（`DO: pause-tasks #72`），仅作记录。
   *
   * 实际挂起状态以派单上的 `paused_reason = asked:<本问题>` 为准：用户手动唤醒某条任务后，
   * 该记录不应继续阻止该任务。读取该字段用于事后核对监工当时判断的影响范围。
   */
  pause_tasks?: number[];
}


// 三种提问方式。
type AskKind = "question" | "choice" | "confirm";

// 受理方：监工或用户。
type AskTo = "supervisor" | "user";


const ASK_KINDS: ReadonlySet<string> = new Set(["question", "choice", "confirm"]);


// 登记一条待裁决问题的入参。
export interface AskInput {
  question: string;
  // 问题背景（申请、命令、诊断依据等），界面按原文展示。
  detail?: string;
  shard?: string;
  kind?: AskKind;
  options?: string[];
  allowNote?: boolean;
  dispatch?: string;
  worker?: string;
  by?: "supervisor" | "worker";
  // 受理方；默认交由用户。
  to?: AskTo;
  // 第几次追问同一派单（从 1 起）：追问轮次达到上限后不再追问，答复按指令落地。
  waitRound?: number;
}


// 一条被忽略的畸形记录：行号、原因、原始文本（截断）。
export interface IgnoredInboxRow {
  // 在文件里的行号，从 1 起。
  line: number;
  // 供人工与日志阅读的原因。
  reason: string;
  // 原始行截断到 200 字符，仅用于定位，避免整份记录写入事件。
  raw: string;
}


// 一次读取的结果。
export interface InboxRead {
  // 通过校验的记录，保持文件顺序。
  rows: InboxRecord[];
  // 畸形记录。条数即“已忽略 N 条”。
  ignored: IgnoredInboxRow[];
  // 因不是 `qa.jsonl` 而被跳过的同目录文件（如 `.tmp`）。
  skipped: string[];
}


// 允许的 `type` / `status` 取值。校验与提示共用这两处定义。
const TYPES = new Set(["ask", "answer"]);

/*
 * 问题行允许的状态取值。`superseded` 是本模块写入的关闭标记，读取方必须识别；
 * 否则已关闭的问题会被当成畸形记录，关闭原因和时间也无法读取。
 */
const STATUSES: ReadonlySet<string> = new Set([
  INBOX_STATUS.open,
  INBOX_STATUS.answered,
  INBOX_STATUS.superseded,
]);

export class InboxModel {
  private static instance: InboxModel | null = null;

  static of(): InboxModel {
    return (InboxModel.instance ??= new InboxModel());
  }

  // 收件箱目录：`<root>/.capitalist/inbox`。
  private inboxDir(root: string): string {
    return inboxLoc.dir(root);
  }

  // 裁决记录的绝对路径：`<root>/.capitalist/inbox/qa.jsonl`。
  inboxLedgerPath(root: string): string {
    return inboxLoc.qa(root);
  }

  // 提问类字段校验：字段缺失视为合法（兼容旧记录），存在时必须自洽。
  private askFieldProblem(r: Record<string, unknown>): string | null {
    const kind = r.kind;
    if (kind !== undefined && (typeof kind !== "string" || !ASK_KINDS.has(kind))) {
      return `提问方式（kind）格式非法：${String(kind)}`;
    }
    if (r.options !== undefined) {
      if (!Array.isArray(r.options) || r.options.length === 0) return "选项（options）必须是非空数组";
      if (!r.options.every((x) => typeof x === "string" && x.trim() !== "")) return "选项（options）里有空项";
      if (kind === "choice" && r.options.length < 2) return "单选题至少有两个选项";
    }
    if (r.allow_note !== undefined && typeof r.allow_note !== "boolean") return "允许补充（allow_note）必须是布尔值";
    for (const key of ["dispatch", "worker"] as const) {
      if (r[key] !== undefined && typeof r[key] !== "string") return `${key} 必须是字符串`;
    }
    if (r.by !== undefined && r.by !== "supervisor" && r.by !== "worker") return `提问方（by）格式非法：${String(r.by)}`;
    if (r.to !== undefined && r.to !== "supervisor" && r.to !== "user") return `受理方（to）格式非法：${String(r.to)}`;
    if (r.wait_round !== undefined && (!Number.isInteger(r.wait_round) || Number(r.wait_round) < 1)) {
      return "追问轮次（wait_round）必须是不小于 1 的整数";
    }
    for (const key of ["intake_at", "escalated_why"] as const) {
      if (r[key] !== undefined && typeof r[key] !== "string") return `${key} 必须是字符串`;
    }
    if (r.pause_tasks !== undefined) {
      if (!Array.isArray(r.pause_tasks) || !r.pause_tasks.every((x) => Number.isInteger(x) && Number(x) > 0)) {
        return "挂起任务（pause_tasks）必须是不小于 1 的整数数组";
      }
    }
    return null;
  }

  // 校验一条记录：读侧逐行调用，不对外暴露。
  private validateInboxRecord(row: unknown): string | null {
    if (!row || typeof row !== "object" || Array.isArray(row)) return "不是对象";
    const r = row as Record<string, unknown>;

    if (r.type === "answer") {
      if (typeof r.qid !== "string" || r.qid.trim() === "") return "回答缺少问题编号（qid）";
      if (String(r.text ?? "").trim() === "") return "回答正文（text）为空";
      r.id = r.qid;
      if (typeof r.status !== "string") r.status = INBOX_STATUS.new;
      return null;
    }

    if (typeof r.id !== "string" || r.id.trim() === "") {
      return r.id === undefined ? "缺少编号（id）" : `编号（id）格式非法：${typeof r.id}`;
    }
    if (typeof r.type !== "string" || !TYPES.has(r.type)) return `类型（type）格式非法：${String(r.type)}`;
    if (typeof r.status !== "string" || !STATUSES.has(r.status)) {
      return `状态（status）格式非法：${String(r.status)}`;
    }
    // text 兼容历史写法：早期监工写 `question`。两者均无才算空。
    const text = String(r.text ?? r.question ?? "").trim();
    if (text === "") return "正文（text）为空";
    return InboxModel.of().askFieldProblem(r);
  }

  /**
   * 同目录下哪些文件不是记录。
   *
   * 显式枚举而不是“只拼路径读一次”：并发写遗留的临时文件必须以可观测的方式跳过。
   * 读不到目录（inbox 尚未建立）时返回空数组，调用方按“无记录”处理。
   */
  private skippedInboxFiles(root: string): string[] {
    let names: string[];
    try {
      names = readdirSync(InboxModel.of().inboxDir(root));
    } catch {
      return [];
    }
    return names.filter((n) => n !== INBOX_LEDGER).sort();
  }

  /**
   * 读裁决记录。
   *
   * 只读 `qa.jsonl`：同目录的 `.tmp`（原子写的临时文件）、`.bak`、`dispatch.jsonl` 等一律
   * 不参与解析，文件名记入 `skipped` 供调用方提示。
   *
   * 畸形行不抛出异常：单行错误数据不该让整份记录不可用，也不能让监工因为一行无法解析就停摆，
   * 但必须计数，使忽略条数可见。
   */
  readInbox(root: string): InboxRead {
    const rows: InboxRecord[] = [];
    const ignored: IgnoredInboxRow[] = [];
    const skipped = InboxModel.of().skippedInboxFiles(root);

    let text: string;
    try {
      text = readFileSync(InboxModel.of().inboxLedgerPath(root), "utf8");
    } catch {
      // 文件不存在或无法读取：无记录，也无畸形行。
      return {rows, ignored, skipped};
    }

    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const s = (lines[i] ?? "").trim();
      if (!s) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(s);
      } catch {
        ignored.push({line: i + 1, reason: "不是合法 JSON", raw: s.slice(0, 200)});
        continue;
      }
      const bad = InboxModel.of().validateInboxRecord(parsed);
      if (bad) {
        ignored.push({line: i + 1, reason: bad, raw: s.slice(0, 200)});
        continue;
      }
      rows.push(parsed as InboxRecord);
    }

    return {rows, ignored, skipped};
  }

  /**
   * 未裁决的问题。
   *
   * 这是监工判断是否暂停派单的唯一依据，因此必须走 {@link readInbox} 的校验：
   * 一条 id 缺失的记录不该让整条流水线停下来。
   */
  openInboxAsks(root: string): InboxRecord[] {
    return InboxModel.of().readInbox(root).rows.filter((q) => q.type === "ask" && q.status === INBOX_STATUS.open);
  }

  /**
   * 登记一条待裁决问题到 `qa.jsonl`。
   *
   * `shard` 必须写：留空会被调度层视为全局问题，连带暂停其他分片；只有全局问题
   * 才留空。与派单关联的问题同时写入 `dispatch`，答复后据此恢复执行。
   *
   * @returns 问题 id，供裁决方记录与本条问题的对应关系。
   */
  appendAsk(root: string, input: AskInput): string {
    /*
     * 编号规则与消息一致：任务号取自派单；监工发起的无归属提问记 `S0`。
     * 旧格式 `Q+秒数+随机后缀` 无法体现归属，也不能按任务检索。
     */
    const taskNo = input.dispatch ? TasksModel.of().taskNoOfDispatchId(input.dispatch) : 0;
    const id = MsgIdModel.of().askId(taskNo > 0 ? taskNo : SUPERVISOR_NO);
    /*
     * 单选至少两项：不足两项的选项无法校验答复，留着会让整条问题被判为畸形记录丢弃，
     * 问题消失、派单却仍在等问题。统一在此归一为自由作答，调用方不必各自判断。
     */
    const picked = Array.isArray(input.options) ? input.options.map((x) => x.trim()).filter(Boolean) : [];
    const options = picked.length >= 2 ? picked : [];
    const kind: AskKind = options.length > 0 ? (input.kind ?? "choice") : "question";
    JsonFileUtils.of().appendJsonl(inboxLoc.qa(root), {
      type: "ask",
      status: INBOX_STATUS.open,
      // 同一毫秒内连续登记时追加序号，保证编号不重复。
      id,
      at: new Date().toISOString(),
      at_ts: Date.now() / 1000,
      text: input.question,
      context: input.detail ?? "",
      kind,
      ...(input.shard ? {shard: input.shard} : {}),
      ...(options.length > 0 ? {options} : {}),
      ...(input.allowNote ? {allow_note: true} : {}),
      ...(input.dispatch ? {dispatch: input.dispatch} : {}),
      ...(input.worker ? {worker: input.worker} : {}),
      ...(input.by ? {by: input.by} : {}),
      ...(input.to ? {to: input.to} : {}),
      ...(input.waitRound ? {wait_round: Math.trunc(input.waitRound)} : {}),
      // 无归属问题先复核，再展示给用户；归属判断统一使用 AskScopeRules。
      ...(AskScopeRules.of().isStandalone({dispatch: input.dispatch ?? "", shard: input.shard ?? ""})
        ? {gate: INBOX_GATE.pending}
        : {}),
    });
    return id;
  }

  /**
   * 回填一条问题并关闭。
   *
   * 定位方式三种：id 精确匹配、正文全文匹配、正文片段匹配。后两种为“无 id 的历史
   * 记录”保留退路：无法关闭时，open ask 会让监工一直暂停派单。
   *
   * @returns 是否命中，以及命中问题的正文。未命中时调用方按“找不到问题”处理。
   */
  answerAsk(
    root: string,
    id: string,
    guidance: string,
    extra: { by?: string; choice?: string } = {},
  ): { ok: boolean; text: string } {
    const file = inboxLoc.qa(root);
    const rows = JsonFileUtils.of().readJsonl<Record<string, unknown>>(file);
    let hit = false;
    let hitText = "";
    for (const r of rows) {
      if (r.type !== "ask") continue;
      const text = String(r.text ?? r.question ?? "");
      const matched = r.id === id || (text !== "" && (text === id || text.includes(id)));
      if (!matched) continue;
      r.status = INBOX_STATUS.answered;
      r.answered_at = new Date().toISOString();
      hit = true;
      hitText = text;
    }
    if (!hit) return {ok: false, text: ""};

    // 同一问题只保留最新一条指导。
    for (const r of rows) {
      if (r.type === "answer" && r.qid === id) r.status = INBOX_STATUS.superseded;
    }
    rows.push({
      at: new Date().toISOString(),
      at_ts: Date.now() / 1000,
      type: "answer",
      qid: id,
      status: INBOX_STATUS.new,
      text: guidance,
      ...(extra.by ? {by: extra.by} : {}),
      ...(extra.choice ? {choice: extra.choice} : {}),
    });
    JsonFileUtils.of().writeJsonl(file, rows);
    return {ok: true, text: hitText};
  }

  // 记录一条答复的落地结论。先写结论再执行动作：动作会开进程、结派单，崩溃后重放会被执行两次。
  // 按正文匹配而不是只按问题号：判定期间用户又答复一次时，结论不能写到新的答复上。
  markAnswerOutcome(root: string, qid: string, outcome: string, text: string): boolean {
    const file = inboxLoc.qa(root);
    const rows = JsonFileUtils.of().readJsonl<Record<string, unknown>>(file);
    const hit = [...rows]
      .reverse()
      .find(
        (r) =>
          r.type === "answer" &&
          r.qid === qid &&
          r.status !== INBOX_STATUS.superseded &&
          !r.outcome &&
          String(r.text ?? "") === text,
      );
    if (!hit) return false;
    hit.outcome = outcome;
    hit.applied_at = new Date().toISOString();
    JsonFileUtils.of().writeJsonl(file, rows);
    return true;
  }

  /**
   * 关闭尚未裁决的问题：`scope.dispatch` 匹配指定派单下的全部问题，`scope.ask` 匹配一个或一组编号。
   * 未关闭的问题会在界面反复弹出，并沿“答复后恢复执行”路径重新拉起已结束的派单。
   */
  closeAsks(root: string, scope: { dispatch?: string; ask?: string | readonly string[] }, reason: string): number {
    const dispatch = String(scope.dispatch ?? "").trim();
    const askIds = new Set(
      (typeof scope.ask === "string" ? [scope.ask] : scope.ask ?? []).map((x) => String(x).trim()).filter(Boolean),
    );
    if (!dispatch && askIds.size === 0) return 0;
    const file = inboxLoc.qa(root);
    const rows = JsonFileUtils.of().readJsonl<Record<string, unknown>>(file);
    let closed = 0;
    for (const r of rows) {
      if (r.type !== "ask" || r.status !== INBOX_STATUS.open) continue;
      if (dispatch && String(r.dispatch ?? "") !== dispatch) continue;
      if (askIds.size > 0 && !askIds.has(String(r.id ?? ""))) continue;
      r.status = INBOX_STATUS.superseded;
      r.closed_at = new Date().toISOString();
      r.closed_reason = String(reason ?? "").slice(0, 200);
      closed += 1;
    }
    if (closed > 0) JsonFileUtils.of().writeJsonl(file, rows);
    return closed;
  }

  /**
   * 记录提问前复核通过：将 `gate` 置为 `passed`，并落库提问背景，后续直接读取。
   * 复核判定过期时不调用本方法，由调用方关闭问题。
   */
  markAskGate(root: string, id: string, background: string): boolean {
    const file = inboxLoc.qa(root);
    const rows = JsonFileUtils.of().readJsonl<Record<string, unknown>>(file);
    const hit = rows.find((r) => r.type === "ask" && r.id === id);
    if (!hit) return false;
    hit.gate = INBOX_GATE.passed;
    hit.gate_at = new Date().toISOString();
    const text = String(background ?? "").trim().slice(0, 300);
    if (text) hit.background = text;
    JsonFileUtils.of().writeJsonl(file, rows);
    return true;
  }

  // 作废挂在该派单下、尚未落地的答复，返回作废条数。派单终结后该派单下的答复已无处送达；留着会在下一轮
  // 被判为“用户要求继续”并把刚结束的派单重开。取消与裁决同时发生时，该情形正是取消后自行恢复的来源。
  dropAnswersFor(root: string, dispatch: string, reason: string): number {
    const target = String(dispatch ?? "").trim();
    if (!target) return 0;
    const file = inboxLoc.qa(root);
    const rows = JsonFileUtils.of().readJsonl<Record<string, unknown>>(file);
    const qids = new Set(
      rows
        .filter((r) => r.type === "ask" && String(r.dispatch ?? "") === target)
        .map((r) => String(r.id ?? "")),
    );
    if (qids.size === 0) return 0;
    let dropped = 0;
    for (const r of rows) {
      if (r.type !== "answer" || !qids.has(String(r.qid ?? ""))) continue;
      if (r.status === INBOX_STATUS.superseded || r.outcome) continue;
      r.status = INBOX_STATUS.superseded;
      r.dropped_at = new Date().toISOString();
      r.dropped_reason = String(reason ?? "").slice(0, 200);
      dropped += 1;
    }
    if (dropped > 0) JsonFileUtils.of().writeJsonl(file, rows);
    return dropped;
  }

  // 记录该问题一并暂停了哪些任务，供事后核对监工的判断范围。
  markAskHold(root: string, id: string, tasks: readonly number[]): boolean {    const file = inboxLoc.qa(root);
    const rows = JsonFileUtils.of().readJsonl<Record<string, unknown>>(file);
    const hit = rows.find((r) => r.type === "ask" && r.id === id);
    if (!hit) return false;
    const nos = tasks.map((n) => Math.trunc(Number(n))).filter((n) => n > 0);
    if (nos.length > 0) hit.pause_tasks = [...new Set(nos)].sort((a, b) => a - b);
    else delete hit.pause_tasks;
    JsonFileUtils.of().writeJsonl(file, rows);
    return true;
  }

  /**
   * 记录监工已受理一条问题。
   *
   * 受理标记用于防止同一问题每轮均调用判定通道；写入后即使本轮判定中断，
   * 下一轮也按“已受理未定论”转交用户，不让工作进程无限期等下去。
   *
   * @returns 是否命中未裁决的问题。
   */
  markAskIntake(root: string, id: string, at: string): boolean {
    const file = inboxLoc.qa(root);
    const rows = JsonFileUtils.of().readJsonl<Record<string, unknown>>(file);
    const hit = rows.find((r) => r.type === "ask" && r.id === id && r.status === INBOX_STATUS.open);
    if (!hit) return false;
    hit.intake_at = at;
    JsonFileUtils.of().writeJsonl(file, rows);
    return true;
  }

  /**
   * 将一条问题转交用户。
   *
   * 改受理方而不是另登记一条：问题仍挂原派单，答复仍沿原路径恢复执行，
   * 用户看到的是同一个问题加上监工的判断。
   */
  escalateAsk(root: string, id: string, why: string): boolean {
    const file = inboxLoc.qa(root);
    const rows = JsonFileUtils.of().readJsonl<Record<string, unknown>>(file);
    const hit = rows.find((r) => r.type === "ask" && r.id === id && r.status === INBOX_STATUS.open);
    if (!hit) return false;
    const reason = String(why ?? "").trim();
    hit.to = "user";
    hit.escalated_why = reason;
    const line = reason ? `监工判断：${reason}` : "";
    const context = String(hit.context ?? "").trim();
    hit.context = line ? (context ? `${context}\n${line}` : line) : context;
    JsonFileUtils.of().writeJsonl(file, rows);
    return true;
  }


  /**
   * 畸形记录的稳定签名，用于“同一批坏行只报一次”。
   *
   * 每轮调度均写一条 warn 会将真正的派单事件挤出窗口；签名变化（出现新坏行、坏行被清理）
   * 才值得再记一条。
   */
  ignoredSignature(ignored: readonly IgnoredInboxRow[]): string {
    if (ignored.length === 0) return "";
    return ignored.map((i) => `${i.line}:${i.reason}`).join("|");
  }
}
