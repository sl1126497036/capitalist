/** 用户消息写入：登记正文、采纳附件并写入消息记录。 */

import {dirname, extname, join} from "node:path";


import {AttachmentsRules} from "../../../model/rules/AttachmentsRules";
import {MsgIdModel, type MsgDirection} from "../../../model/message/MsgIdModel";
import {MessagesModel} from "../../../model/message/MessagesModel";
import {PathsModel} from "../../../model/record/PathsModel";
import {LedgerModel} from "../../../model/record/LedgerModel";


// 一条用户消息的标识与消息自带的附件。
export interface UserMessage {
  // 消息标识（`2-U2W-<毫秒>`），随事件与指令传到派单。
  id: string;
  // 消息自带的附件路径（去重，保持出现顺序）。
  atts: string[];
}

export class MessageWriteService {
  private static instance: MessageWriteService | null = null;

  static of(): MessageWriteService {
    return (MessageWriteService.instance ??= new MessageWriteService());
  }

  /**
   * 将附件改为“消息 id + 序号”命名：`20261105111902-r2k92p.png` -> `<msgId>-1.png`。
   *
   * 复制失败或源文件已不存在时保留原路径：丢失一张图优于整条消息写入失败。
   */
  adoptAttachmentsForMessage(root: string, paths: readonly string[], msgId: string): string[] {
    const id = String(msgId ?? "").trim();
    if (!id) return [...paths];
    return paths.map((raw, i) => {
      const p = String(raw ?? "").trim();
      if (!p) return p;
      const ext = extname(p) || ".png";
      const dest = join(dirname(p), `${id}-${i + 1}${ext}`);
      if (p === dest) return dest;
      if (!PathsModel.of().pathExists(p)) return p;
      return PathsModel.of().copyFileTo(p, dest) ? dest : p;
    });
  }

  /**
   * 记录一条用户消息，返回标识与附件。消息以事件 `supervisor_chat_ask` 为准，标识写在事件上，
   * 后续指令与派单只携带标识，附件按标识回查。
   * 引用信息（被引消息标识与原文摘要）与正文一起写入事件。实时路径上前端自带引用，
   * 但轮询或重建时只能读事件，缺少上述两个字段，引用块就会消失。
   */
  recordUserMessage(
    root: string,
    input: {
      text: string;
      thread?: string;
      atts?: string[];
      quote?: string;
      quoteText?: string;
      // 界面选中的技能名：写入消息流，气泡据此显示附带的技能。
      skills?: string[];
      // 归属任务号；默认 `S0`（监工面板全局）。
      taskNo?: string | number;
      // 方向：由承接方决定，取 `userMsgDirectionOf` 的结果；必填，不设默认。
      direction: MsgDirection;
    },
  ): UserMessage {
    // 图片在本函数统一编号（`[附件] x.png` -> `[图1] x.png`），后续环节沿用同一编号。
    let text = AttachmentsRules.of().numberAttachmentLines(String(input.text ?? ""));
    /*
     * 方向必须由调用方给出。默认为 `U2W` 会将漏传方向的调用静默记为用户发给工作进程的消息，事后无法与真实消息区分，因此直接报错。
     */
    const direction = String(input.direction ?? "").trim();
    if (!MsgIdModel.of().isUserMsgDirection(direction)) {
      throw new Error(`用户消息缺少方向：请指定由工作进程还是监工承接。`);
    }
    const id = MessagesModel.of().newMessageId(input.taskNo ?? "S0", direction);
    /*
     * 附件按“消息 id + 序号”另存一份（`<msgId>-1.png`）：把归属消息与序号写入文件名，
     * 便于各环节核对，避免错用。原文中的路径同步替换为新路径。
     */
    const own = input.atts?.length
      ? [...new Set(input.atts.map((p) => String(p ?? "").trim()).filter(Boolean))]
      : AttachmentsRules.of().attachmentsIn(text);
    const atts = MessageWriteService.of().adoptAttachmentsForMessage(root, own, id);
    for (let i = 0; i < own.length; i += 1) {
      const from = own[i]!;
      const to = atts[i]!;
      if (from && to && from !== to) text = text.split(from).join(to);
    }
    const quote = String(input.quote ?? "").trim();
    const quoteText = String(input.quoteText ?? "").trim();
    const skills = Array.isArray(input.skills) ? input.skills.map((s) => String(s).trim()).filter(Boolean) : [];
    LedgerModel.of().recordEvent(root, "supervisor_chat_ask", {
      msg_id: id,
      text,
      thread: input.thread ?? "",
      from: "user",
      atts,
      ...(skills.length ? {skills} : {}),
      ...(quote ? {quote} : {}),
      ...(quote ? {quote_text: quoteText} : {}),
    });
    return {id, atts};
  }
}
