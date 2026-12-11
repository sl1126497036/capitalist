// 用户消息的标识与附件归属。

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {LedgerModel} from "../record/LedgerModel";
import {MsgIdModel, type MsgDirection} from "./MsgIdModel";


export interface ShotRef {
  // 从 1 起的编号，提示词里的 `ATT:` 行据此指代。
  index: number;
  path: string;
  // 来源消息标识（`2-U2W-<毫秒>` 等）。
  msg_id: string;
  // 所属会话（空串 = 监工会话）。
  thread: string;
  // 发送时刻（ISO，提示词里只取时分秒）。
  at: string;
}

export class MessagesModel {
  private static instance: MessagesModel | null = null;

  static of(): MessagesModel {
    return (MessagesModel.instance ??= new MessagesModel());
  }

  /**
   * 生成用户消息编号（落盘形式，不带 `#`）。
   *
   * @param taskNo 归属任务号；无任务号上下文（监工面板全局）传 `S0`。
   * @param direction 方向（`U2W` 用户发给工作进程，`U2S` 用户发给监工）。
   */
  newMessageId(taskNo: string | number, direction: MsgDirection, now = Date.now()): string {
    return MsgIdModel.of().msgId(taskNo, direction, now);
  }

  /**
   * 按消息标识取该消息自身的附件。
   *
   * @returns 找到时为该消息的附件数组（无附件时为空数组）；找不到（旧记录无标识、
   *          标识有误）返回 null，调用方据此决定是否退回到指令上固化的 `atts`。
   */
  attachmentsOfMessage(root: string, msgId: string): string[] | null {
    const id = String(msgId ?? "").trim();
    if (!id) return null;
    const rows = JsonFileUtils.of().readJsonl<{ msg_id?: unknown; atts?: unknown }>(LedgerModel.of().eventsPath(root));
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      if (!row || String(row.msg_id ?? "") !== id) continue;
      const atts = row.atts;
      return Array.isArray(atts) ? atts.map((p) => String(p)).filter(Boolean) : [];
    }
    return null;
  }

  // 最近一段时间内该会话上传过的图片，按时间正序编号。
  recentShots(
    root: string,
    opts: { thread?: string | undefined; limit?: number } = {},
  ): ShotRef[] {
    const limit = Math.max(1, Math.min(40, opts.limit ?? 12));
    const rows = JsonFileUtils.of().readJsonl<{
      event?: unknown;
      kind?: unknown;
      at?: unknown;
      thread?: unknown;
      msg_id?: unknown;
      atts?: unknown
    }>(
      LedgerModel.of().eventsPath(root),
    );
    const out: ShotRef[] = [];
    for (const row of rows) {
      const ev = String(row.event ?? row.kind ?? "");
      if (ev !== "supervisor_chat_ask" && ev !== "supervisor_reply") continue;
      const atts = Array.isArray(row.atts) ? row.atts.map((p) => String(p ?? "")).filter(Boolean) : [];
      if (atts.length === 0) continue;
      const threadOf = String(row.thread ?? "");
      if (opts.thread !== undefined && threadOf !== String(opts.thread ?? "")) continue;
      for (const p of atts) {
        out.push({
          index: 0,
          path: p,
          msg_id: String(row.msg_id ?? ""),
          thread: threadOf,
          at: String(row.at ?? ""),
        });
      }
    }
    const seen = new Set<string>();
    const uniq: ShotRef[] = [];
    for (const s of out) {
      if (seen.has(s.path)) continue;
      seen.add(s.path);
      uniq.push(s);
    }
    const tail = uniq.slice(-limit);
    return tail.map((s, i) => ({...s, index: i + 1}));
  }
}
