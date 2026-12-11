// 申报队列（`.capitalist/mq/reports.jsonl`）：工作进程 -> 监工的单向事件流。

import {existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from "node:fs";


import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {mq as mqLoc, runtime as runtimeLoc} from "../record/PathLayoutModel";
import {MsgIdModel, SUPERVISOR_NO} from "../message/MsgIdModel";
import {TasksModel} from "../record/TasksModel";


export type MqKind = string;


// 严重程度，决定监工是否需要调用模型判定。
export const MQ_SEVERITY = Object.freeze({
  info: "info",
  warn: "warn",
  critical: "critical",
} as const);


export type MqSeverity = (typeof MQ_SEVERITY)[keyof typeof MQ_SEVERITY];


// 该申报需要监工执行的处理。
export const MQ_NEEDS = Object.freeze({
  none: "none",
  decision: "decision",
  intervention: "intervention",
} as const);


export type MqNeeds = (typeof MQ_NEEDS)[keyof typeof MQ_NEEDS];



// 一条申报。
export interface MqMessage {
  id: string;
  at: string;
  at_ts: number;
  // 发件的工作进程号（`2-P1`）。
  from: string;
  dispatch: string;
  shard: string;
  kind: MqKind;
  severity: MqSeverity;
  text: string;
  // 证据：日志片段、文件路径、命令输出。监工据此判断，不依赖自述。
  evidence?: string;
  needs: MqNeeds;
  // 监工处理后的结论，由监工回填（工作进程不写）。
  verdict?: string;
  verdict_why?: string;
}

export class MqModel {
  private static instance: MqModel | null = null;

  static of(): MqModel {
    return (MqModel.instance ??= new MqModel());
  }

  mqDir(root: string): string {
    return mqLoc.dir(root);
  }

  mqPath(root: string): string {
    return mqLoc.reports(root);
  }

  private cursorPath(root: string): string {
    return mqLoc.cursor(root);
  }

  private newId(dispatch: string): string {
    // 申报由工作进程发给监工；归属任务号从派单号反解，取不到时与监工面板共用占位 `S0`。
    const no = TasksModel.of().taskNoOfDispatchId(dispatch);
    return MsgIdModel.of().msgId(no > 0 ? no : SUPERVISOR_NO, MsgIdModel.of().directionOf("worker", "supervisor"));
  }

  // 追加一条申报。返回保存后的完整记录。
  appendMq(
    root: string,
    input: Omit<MqMessage, "id" | "at" | "at_ts"> & { id?: string },
  ): MqMessage {
    const msg: MqMessage = {
      id: input.id ?? MqModel.of().newId(String(input.dispatch ?? "")),
      at: new Date().toISOString(),
      at_ts: Date.now() / 1000,
      from: input.from,
      dispatch: input.dispatch,
      shard: input.shard,
      kind: input.kind,
      severity: input.severity,
      text: input.text,
      needs: input.needs,
      ...(input.evidence ? {evidence: input.evidence} : {}),
    };
    try {
      mkdirSync(MqModel.of().mqDir(root), {recursive: true});
    } catch {
      // 目录已存在
    }
    JsonFileUtils.of().appendJsonl(MqModel.of().mqPath(root), msg);
    return msg;
  }

  // 消费位置（字节偏移）。缺失即从头读。
  private readCursor(root: string): number {
    try {
      const raw = JSON.parse(readFileSync(MqModel.of().cursorPath(root), "utf8")) as { offset?: number };
      const n = Number(raw.offset ?? 0);
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  // 记下消费位置。只前进，不回退，重放旧消息会将已处理过的结论再执行一次。
  /*
   * 该申报是否进判定。展示层也按同一判据区分「等结论」与「不必回」，
   * 否则同一条规则会在两处各写一份，进度类申报会一直挂着待办。
   */
  needsTriage(m: {kind?: unknown; severity?: unknown; needs?: unknown}): boolean {
    if (m.needs === MQ_NEEDS.decision || m.needs === MQ_NEEDS.intervention) return true;
    if (m.severity === MQ_SEVERITY.warn || m.severity === MQ_SEVERITY.critical) return true;
    return new Set(["stuck", "risk", "deviation", "quality", "done", "question"]).has(String(m.kind));
  }

  /*
   * 申报的受理状态：申报在等监工答复，有 `mq_triage` 即为已答复。
   * 进度类申报不进判定，永远等不到答复，不挂待办。
   */
  receiptState(m: {kind?: unknown; severity?: unknown; needs?: unknown}, triaged: boolean): string {
    if (triaged) return "done";
    return this.needsTriage(m) ? "pending" : "";
  }

  commitCursor(root: string, offset: number): void {
    const cur = MqModel.of().readCursor(root);
    if (offset <= cur) return;
    try {
      mkdirSync(MqModel.of().mqDir(root), {recursive: true});
      writeFileSync(MqModel.of().cursorPath(root), JSON.stringify({offset, at: new Date().toISOString()}));
    } catch {
      // 游标写入失败可忽略：下次消费会从 readCursor 读到的旧位置重放，不影响正确性
    }
  }

  /**
   * 读尚未消费的申报，并给出新的消费位置。
   *
   * 逐行解析：畸形行跳过但不阻断后续行，同时报出“跳过了几行”。一条损坏的记录
   * 不该让整批申报均无法读取，也不应被静默忽略。
   */
  /**
   * 读游标之后的申报。
   *
   * `from` 用于临时抬高读取位置：判定尚未得出结论时，落盘游标要保持在原处，但同一批不该每轮重读。
   */
  readPendingMq(
    root: string,
    from?: number,
  ): {
    messages: MqMessage[];
    nextOffset: number;
    skipped: number;
  } {
    const file = MqModel.of().mqPath(root);
    if (!existsSync(file)) return {messages: [], nextOffset: MqModel.of().readCursor(root), skipped: 0};
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      return {messages: [], nextOffset: MqModel.of().readCursor(root), skipped: 0};
    }
    const cursor = typeof from === "number" ? from : MqModel.of().readCursor(root);
    const start = Math.min(cursor, size);
    if (start >= size) return {messages: [], nextOffset: start, skipped: 0};

    let text = "";
    try {
      const fd = readFileSync(file);
      text = fd.subarray(start).toString("utf8");
    } catch {
      return {messages: [], nextOffset: start, skipped: 0};
    }
    // 只消费到最后一个换行：半行留给下一次，否则会解析出半条记录。
    const lastNl = text.lastIndexOf("\n");
    if (lastNl < 0) return {messages: [], nextOffset: start, skipped: 0};
    const consumed = text.slice(0, lastNl + 1);
    const nextOffset = start + Buffer.byteLength(consumed, "utf8");

    const messages: MqMessage[] = [];
    let skipped = 0;
    for (const line of consumed.split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as MqMessage;
        if (typeof row.id !== "string" || typeof row.kind !== "string") {
          skipped += 1;
          continue;
        }
        messages.push(row);
      } catch {
        skipped += 1;
      }
    }
    return {messages, nextOffset, skipped};
  }
}
