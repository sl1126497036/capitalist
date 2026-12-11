/**
 * 记录自身的消息编号：只为监工产生的记录分配编号，用户发言沿用 `msg_id`。
 *
 * `msg_id` 是「触发该记录的用户消息」，不是记录自身的编号；沿用会使读取方将监工消息误认为用户消息。
 */
import {MsgIdModel} from "./MsgIdModel";
import {TasksModel} from "../record/TasksModel";


// 插话记录中由本模块负责的几个字段；不引入 `Directive` 类型，避免 core 内互相依赖。
type StampableDirective = {
  id?: string;
  at?: string;
  at_ts?: number;
  msg_id?: string;
  quote?: string;
  quote_text?: string;
};

export class MsgIdentityModel {
  private static instance: MsgIdentityModel | null = null;

  static of(): MsgIdentityModel {
    return (MsgIdentityModel.instance ??= new MsgIdentityModel());
  }

  /**
   * 记录自身的消息编号；非监工来源返回空串，由调用方继续沿用 `msg_id`。
   *
   * 监工生成的内容写入 `direct.jsonl`，收件人是工作进程，方向记 `S2W`。
   *
   * @param via 指令来源，`capitalist` 表示监工对话层生成。
   * @param target 目标派单 id；任务号从中反解，取不到时用监工面板占位 `S0`。
   */
  directiveOwnId(via: string | undefined, target: string | undefined, now = Date.now()): string {
    if (String(via ?? "") !== "capitalist") return "";
    const no = TasksModel.of().taskNoOfDispatchId(String(target ?? ""));
    return MsgIdModel.of().msgId(no > 0 ? no : "S0", MsgIdModel.of().directionOf("supervisor", "worker"), now);
  }

  /**
   * 为一条插话补全身份、引用，并顺延时间戳。监工来源使用自身编号（`S`）；用户来源沿用触发该插话的用户消息号
   * （`U2W` / `U2S`）——用户消息在对话记录里也有一条 `supervisor_chat_ask`，两处共用同一编号才能合并成一条消息，
   * 因此每条插话均带可引用的编号，无需在使用时按记录行号补号。
   * 同一毫秒连续产生两条时 `directiveRef` 会指向同一行、结论落在相邻记录上；与前一条相同或更早（时钟回拨）则顺延 1ms。
   */
  stampDirective(
    rec: StampableDirective,
    input: { via?: string; target?: string; msgId?: string; quote?: string; quoteText?: string },
    prevAt: string,
  ): void {
    const ownId = MsgIdentityModel.of().directiveOwnId(input.via, input.target) || String(input.msgId ?? "").trim();
    if (ownId) rec.id = ownId;
    if (input.msgId) rec.msg_id = String(input.msgId);
    const quoteRef = String(input.quote ?? "").trim();
    if (quoteRef) rec.quote = quoteRef;
    const quoteText = String(input.quoteText ?? "").trim();
    if (quoteRef && quoteText) rec.quote_text = quoteText;
    const at = String(rec.at ?? "");
    if (prevAt && at && prevAt >= at) {
      const next = new Date(new Date(prevAt).getTime() + 1);
      if (Number.isFinite(next.getTime())) {
        rec.at = next.toISOString();
        rec.at_ts = next.getTime() / 1000;
      }
    }
  }
}
