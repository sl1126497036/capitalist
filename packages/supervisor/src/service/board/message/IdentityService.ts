/**
 * 消息流中的身份与送达状态：过程号与块号、事件消息号、指令的送达结果。
 * 过程信息没有落盘原文，引用后查不到内容，因此自成一个编号体系，第二段固定 `proc`；
 * 送达状态按记录字段判定，不解析界面文案，避免文案调整后判断失效。
 */

import {MsgIdModel, SUPERVISOR_NO} from "../../../model/message/MsgIdModel";
import {SourcesService} from "./SourcesService";
import {REFUNDABLE_EVENTS, type Delivery} from "./MessageSnapshotService";


/**
 * 过程信息的段：一条过程记录渲染出的每一块各占一段。段名一律小写全词，与消息号的大写
 * 方向段（`U2W`… 与旧 `W`/`S`/`SP`）区分明显，形态判断不会把块号认成消息号。
 * 新增段必须同时更新前端的同名表。
 */
export const PROC_SEGMENTS = Object.freeze({
  output: "out",
  thinking: "think",
  tool: "tool",
  engine: "engine",
  empty: "empty",
  event: "event",
  say: "say",
  superseded: "superseded",
} as const);

export type ProcSegment = (typeof PROC_SEGMENTS)[keyof typeof PROC_SEGMENTS];

/** 过程号的中间键：`110-proc-<毫秒>` 里的 `proc`，短且与 `capitalist proc` 同源。 */
export const PROC_KEY = "proc";


// 单次重建内的发号器，由构建函数在建消息前创建。
export type MsgIdScope = ReturnType<MsgIdModel["msgIdScope"]>;

// 单次重建内的过程号发号器：同一任务号与同一毫秒，第二条起追加序号。
export type ProcNoScope = (taskNo: string, ms: number) => string;


export interface EventRefOptions {
  taskNo: string;
  nextId: MsgIdScope;
  nextProcNo: ProcNoScope;
}


export interface EventRef {
  id: string;
  // 过程标记：不是消息，界面不显示编号，也不提供引用。
  view: boolean;
}


/** 对话层写入的提问事件：收件方已经读取，恒为已送达。 */
export const DELIVERED: Delivery = "ok";

export class IdentityService {
  private static instance: IdentityService | null = null;

  static of(): IdentityService {
    return (IdentityService.instance ??= new IdentityService());
  }

  /**
   * 过程号：`任务号-proc-毫秒[-序号]`。毫秒取记录自身的创建时刻，同一任务号下按时间有序；
   * 同一毫秒有两条以上记录时才追加序号，序号从 1 起，只在重复时出现。
   */
  procNo(taskNo: string, ms: number, seq = 0): string {
    const t = Math.max(0, Math.trunc(Number(ms) || 0));
    const s = Math.max(0, Math.trunc(Number(seq) || 0));
    return `${this.procTaskNo(taskNo)}-${PROC_KEY}-${t}${s > 0 ? `-${s}` : ""}`;
  }

  /**
   * 过程号发号器：投影每轮重算，同一条记录必须拿到同一个号，否则刷新一次就会作为新块重新显示。
   * 序号只由“任务号 + 毫秒”的出现次序决定，不使用内容指纹。
   */
  procNoScope(): ProcNoScope {
    const used = new Map<string, number>();
    return (taskNo: string, ms: number) => {
      const t = Math.max(0, Math.trunc(Number(ms) || 0));
      const key = `${this.procTaskNo(taskNo)}\u0000${t}`;
      const seq = used.get(key) ?? 0;
      used.set(key, seq + 1);
      return this.procNo(taskNo, t, seq);
    };
  }

  /**
   * 块号：`过程号-段-块键`。块键是该过程记录里同类段的出现序，从 1 起。
   * 不能用内容指纹当块键：记录一增长指纹就变，同一块会被视为新块重新显示。
   */
  blockId(procNo: string, seg: ProcSegment, n: number): string {
    const k = Math.max(1, Math.trunc(Number(n) || 1));
    return `${String(procNo ?? "").trim()}-${seg}-${k}`;
  }

  /** 是否过程号或块号：第二段等于 `proc`。引用与复制一律据此跳过。 */
  isProcNo(id: string): boolean {
    const parts = String(id ?? "").trim().split("-");
    return parts.length >= 3 && parts[1] === PROC_KEY;
  }

  /**
   * 过程号的任务号段。派单号与进程号都形如 `任务号-序号`，取首段即任务号；
   * 取不到时用 `S0` 表示监工面板自身的过程记录。
   */
  procTaskNo(taskNo: string): string {
    const first = String(taskNo ?? "").trim().split("-")[0] ?? "";
    return first || SUPERVISOR_NO;
  }

  /**
   * 事件在界面上的身份。事件自带消息号时直接使用；可引用但缺号的事件补一个号；
   * 其余按过程块处理。补号必须走同一次重建的发号器，否则同一事件每轮会换号。
   */
  eventRef(e: Record<string, unknown>, opts: EventRefOptions): EventRef {
    const own = String((e as { msg_id?: unknown }).msg_id ?? (e as { id?: unknown }).id ?? "").trim();
    if (MsgIdModel.of().isMsgNo(own)) return {id: own, view: false};
    // 事件落盘时带 at；缺失时按 0 取号，比取当前时间稳定。
    const born = Math.round(SourcesService.of().atTs(String(e.at ?? "")) * 1000);
    const name = String(e.event ?? e.kind ?? "");
    if (REFUNDABLE_EVENTS.has(name)) {
      // 分诊答复发给申报的工作进程，其余可引用事件都是监工发给用户。
      const dir = name === "mq_triage"
        ? MsgIdModel.of().directionOf("supervisor", "worker")
        : MsgIdModel.of().replyDirectionOf("supervisor");
      return {id: opts.nextId(opts.taskNo, dir, born), view: false};
    }
    return {id: this.blockId(opts.nextProcNo(opts.taskNo, born), PROC_SEGMENTS.event, 1), view: true};
  }

  /**
   * 插话记录的送达状态。
   *
   * 未被领取时为待送达；领取后按投递路径判定。目标派单已结束、无法投递的记录
   * 无进程接收，判为未送达。
   */
  directiveDelivery(r: { consumed?: unknown; consumed_via?: unknown }): Delivery {
    if (r.consumed !== true) return "pending";
    return String(r.consumed_via ?? "") === "dropped" ? "bad" : "ok";
  }
}
