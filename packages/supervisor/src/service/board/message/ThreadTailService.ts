/**
 * 会话增量推流：按固定节拍比对当前视图，只把变化推给前端。
 * 帧里带投影后的消息而非日志行，打字机才与消息列表同源：形状变了发 `change`，正文只增长时发 `tail`。
 */

import {MessageStreamService} from "./MessageStreamService";
import type {ThreadMessage} from "./MessageSnapshotService";
import {LedgerModel} from "../../../model/record/LedgerModel";


/** 一帧的数据。`tail` 帧带消息本体，`change` 帧只报结构变了。 */
export interface ThreadTailFrame {
  thread: string;
  seq: number;
  message?: ThreadMessage;
}

export type TailSend = (event: "tail" | "change", data: ThreadTailFrame) => void;


/** 末条消息的比对依据：条数、身份、正文长度与旁路字段长度。 */
export interface Sig {
  n: number;
  id: string;
  text: number;
  aux: number;
}

export interface ThreadTailStream {
  /** 连接建立时对齐基线：首次比对只记录状态，不发帧，历史内容由首轮取数负责。 */
  prime(): void;

  /** 比对一次并推送必要的帧。调用方按固定节拍调用。 */
  tick(): void;
}

/**
 * 监工面板的指纹节流：事件文件随心跳持续增长，按 500ms 原样比对会让前端一直取数。
 * 降到 1 秒并只在指纹变化时发帧，时间线仍比分片轮询及时。
 */
const SUPERVISOR_TICK_MS = 1_000;

export class ThreadTailService {
  private static instance: ThreadTailService | null = null;

  static of(): ThreadTailService {
    return (ThreadTailService.instance ??= new ThreadTailService());
  }

  /**
   * 一条消息的指纹。`text` 单独记长度：只有该字段能续打；其余字段合成长度，
   * 取值变化表示列表中的对应行已过期（工具结果、送达状态等），需要取数。
   */
  sigOf(n: number, last: ThreadMessage): Sig {
    const {text, ...rest} = last as ThreadMessage & { text?: string };
    return {n, id: String(last.id ?? ""), text: String(text ?? "").length, aux: JSON.stringify(rest).length};
  }

  /**
   * 一次比对的结论：`change` 要取数，`tail` 只有正文变长可续打，空串为无变化。
   * 条数、末条换人、任何字段变短（日志重写或回滚）都按 `change` 处理。
   */
  tailStepOf(prev: Sig | null, next: Sig): "change" | "tail" | "" {
    if (!prev) return "";
    if (next.n !== prev.n || next.id !== prev.id || next.text < prev.text || next.aux < prev.aux) return "change";
    if (next.text > prev.text) return "tail";
    if (next.aux > prev.aux) return "change";
    return "";
  }

  /**
   * 建一条连接的推流器：`thread` 为空表示监工面板，改为轮询事件文件。
   * `shard` 与会话 id 一起定位投影范围；`send` 负责序列化与容错。
   */
  createThreadTailStream(root: string, thread: string, shard: string, send: TailSend): ThreadTailStream {
    return thread
      ? ThreadTailService.of().threadStream(root, thread, shard, send)
      : ThreadTailService.of().supervisorStream(root, send);
  }

  /** 会话：末条消息的正文增长发 `tail`，列表形状变化发 `change`。 */
  private threadStream(root: string, thread: string, shard: string, send: TailSend): ThreadTailStream {
    let seq = 0;
    let prev: Sig | null = null;

    // 列表为空时不推：没有正文可打，结构变化由取数负责。
    const sample = (): { n: number; last: ThreadMessage | undefined } => {
      const page = MessageStreamService.of().messages(root, thread, shard, {limit: 300});
      return {n: page.messages.length, last: page.messages[page.messages.length - 1]};
    };
    const read = (): { sig: Sig; last: ThreadMessage } | null => {
      const {n, last} = sample();
      return last ? {sig: this.sigOf(n, last), last} : null;
    };

    return {
      prime: (): void => {
        prev = read()?.sig ?? null;
      },
      tick: (): void => {
        const cur = read();
        if (!cur) return;
        const step = this.tailStepOf(prev, cur.sig);
        prev = cur.sig;
        if (step === "change") send("change", {thread, seq: ++seq});
        else if (step === "tail") send("tail", {thread, seq: ++seq, message: cur.last});
      },
    };
  }

  /** 监工面板：事件文件指纹变化即发 `change`，正文由前端整窗合并。 */
  private supervisorStream(root: string, send: TailSend): ThreadTailStream {
    let seq = 0;
    let stamp = "";
    let at = 0;

    return {
      prime: (): void => {
        stamp = LedgerModel.of().eventsStamp(root);
      },
      tick: (): void => {
        const now = Date.now();
        if (now - at < SUPERVISOR_TICK_MS) return;
        const next = LedgerModel.of().eventsStamp(root);
        if (next === stamp) return;
        stamp = next;
        at = now;
        send("change", {thread: "", seq: ++seq});
      },
    };
  }
}
