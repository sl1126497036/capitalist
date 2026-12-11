/**
 * 对话通道的文本处理：诊断解码、尾部截断、静默退出的说明与上游错误识别。
 *
 * 判定本身集中在 `./fault`（按作用域取样本），本文件只做解码与文案映射。
 */

// 故障判定集中在 `./fault`：本文件只提供文本来源，不另写正则与阈值。
import {FaultService} from "./FaultService";


// 进程静默退出时的说明；与额度耗尽分开，后者会写入不按时间过期的 quota.json。
export const NO_OUTPUT_TEXT = "模型未返回内容：请重试；若持续失败，请检查登录状态或通道连接";

export class ChatTextService {
  private static instance: ChatTextService | null = null;

  static of(): ChatTextService {
    return (ChatTextService.instance ??= new ChatTextService());
  }

  /**
   * 解码诊断输出：正常按 UTF-8；出现替换字符时改用 GBK（Windows OEM 代码页）。
   * 仅用于错误判定与诊断日志，不参与协议解析。
   */
  decodeDiag(buf: Buffer): string {
    const utf8 = buf.toString("utf8");
    if (!utf8.includes("\uFFFD")) return utf8;
    try {
      return new TextDecoder("gbk").decode(buf);
    } catch {
      return utf8;
    }
  }

  // 失败说明拼接诊断路径；无诊断文件时原样返回。
  withDiag(text: string, file: string): string {
    return file ? `${text}；诊断信息见 ${file}` : text;
  }

  // stderr 过长时取尾部：失败原因通常出现在末尾。
  tailOf(s: string, n = 600): string {
    const t = String(s ?? "").trim();
    return t.length > n ? t.slice(-n) : t;
  }

  /**
   * 进程正常退出却无输出时给出可读原因，区分额度耗尽、登录失效与限流，否则返回退出码描述。
   * 不携带上游原文：账号链接、request-id 与会话 id 属于账号信息，只留在工作进程日志。
   * 判定本身在 `./fault` 的 `judgeFault("diag", …)`，这里只做文案映射。
   */
  emptyExitReason(err: string, code: number | null, signal: NodeJS.Signals | null): string {
    const kind = FaultService.of().judgeFault("diag", err);
    if (kind) return FaultService.of().faultText(kind);
    const tail = ChatTextService.of().tailOf(err);
    /*
     * stderr 为空且 code 0 退出只说明未留下诊断信息，不能断言额度耗尽：登录失效、通道中断、
     * 上游拒绝均属此类情形，而误判会写入不过期的 quota.json 长期短路。判定只认 judgeFault。
     */
    if (!tail && (code === 0 || (code === null && signal === null))) return NO_OUTPUT_TEXT;
    if (tail) return "模型已退出，未返回内容：请重试或查看诊断信息";
    return "模型已退出，未返回内容";
  }

  /**
   * 从会话原始输出里取上游错误原因：正文为空时 `result` 行才带 errors。
   * 交给 `judgeFault("stream", …)` 只认协议行，返回文案不含上游原文。
   */
  upstreamErrorOf(raw: string): string {
    return FaultService.of().faultText(FaultService.of().judgeFault("stream", raw));
  }
}
