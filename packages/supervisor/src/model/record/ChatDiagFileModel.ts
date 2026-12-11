/**
 * 对话诊断日志：将 CLI 原始输出尾部写到本机临时目录，返回路径。
 * 界面文案不携带原文（含账号链接、请求号与会话号），只返回路径供排查。
 */

import {appendFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

export class ChatDiagFileModel {
  private static instance: ChatDiagFileModel | null = null;

  static of(): ChatDiagFileModel {
    return (ChatDiagFileModel.instance ??= new ChatDiagFileModel());
  }

  // 写入一条诊断记录并返回文件路径；写入失败返回空串，不影响主流程。
  writeChatDiagFile(rec: Record<string, unknown>): string {
    const file = join(tmpdir(), "capitalist-chat-diag.log");
    try {
      appendFileSync(file, `${JSON.stringify(rec)}\n`, "utf8");
    } catch {
      return "";
    }
    return file;
  }
}
