/**
 * 派单抬头：提示词第一块里那一行 `派单 4-1（标题 …）：`。
 */

import type {Dispatch} from "../../../model/record/DispatchReadsModel";

export class HeadPromptService {
  private static instance: HeadPromptService | null = null;

  static of(): HeadPromptService {
    return (HeadPromptService.instance ??= new HeadPromptService());
  }

  /**
   * 派单在提示词里的抬头，例如 `派单 4-1（标题 列出所有含中文的文件）：`。
   *
   * 不写任务树坐标：工作进程只执行本派单，本派单在任务树中的位置无可执行含义。
   * 写入后会被工作进程复述。申报里出现“第一层第二个节点：…”，用户须回头对照任务树查找。
   * 分片则只在确有分片时写，分片对应会话归属，是可执行信息。
   */
  dispatchHead(d: Dispatch, title: string): string {
    const bits = [d.shard ? `分片 ${d.shard}` : "", title ? `标题 ${title}` : ""].filter(Boolean);
    return bits.length ? `派单 ${d.id}（${bits.join("，")}）：` : `派单 ${d.id}：`;
  }
}
