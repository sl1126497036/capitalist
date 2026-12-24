/** 会话消息增量裁剪与游标推进：投影与会话取数共用同一规则。
 *  游标之后的新消息、结果晚到与内容被改写的行都要补发；运行中进程只重发最新时刻的
 *  工作进程视图块（会增长的片段），不把最新对话气泡当作尾部片段反复下发。 */

import {SourcesService} from "./SourcesService";
import type {ThreadMessage} from "./MessageSnapshotService";


export interface IncrementScope {
  since: number;
  live?: boolean;
  touched?: ReadonlyMap<string, number>;
}


export class MessageIncrementRules {
  private static instance: MessageIncrementRules | null = null;

  static of(): MessageIncrementRules {
    return (MessageIncrementRules.instance ??= new MessageIncrementRules());
  }

  visibleOf(messages: readonly ThreadMessage[], scope: IncrementScope): ThreadMessage[] {
    const since = Number(scope?.since ?? 0);
    if (!(since > 0)) return [...messages];
    let maxAt = 0;
    for (const m of messages) maxAt = Math.max(maxAt, SourcesService.of().atTs(m.at));
    const liveTail = scope.live === true && maxAt > 0;
    const touched = scope.touched;
    return messages.filter((m) =>
      (m.kind === "tool" && Boolean(m.result_at) && SourcesService.of().atTs(m.result_at) > since)
      || SourcesService.of().atTs(m.at) > since
      || (touched?.get(m.id) ?? 0) > since
      || (liveTail && m.role === "worker" && m.view === true && SourcesService.of().atTs(m.at) === maxAt)
    );
  }

  cursorOf(messages: readonly ThreadMessage[], since: number, touched?: ReadonlyMap<string, number>): number {
    let next = since > 0 ? since : 0;
    for (const m of messages) {
      const ts = Math.max(
        SourcesService.of().atTs(m.at),
        SourcesService.of().atTs(m.result_at),
        touched?.get(m.id) ?? 0,
      );
      if (ts > next) next = ts;
    }
    return next;
  }
}
