/**
 * lane 命名规则：会话名到折叠 kind、派单号到工作进程 lane 的纯字符串换算。
 *
 * 只做字符串判断与拼接，不读写文件，也不持有状态。
 */

import type {FoldKind} from "../Types";

export class LaneUtils {

// lane 名只允许字母、数字、点、下划线与连字符，且首字符为字母或数字：该名称直接用作目录名。
  static isHistoryLane(lane: string): boolean {
    return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(String(lane ?? ""));
  }


// 会话基名决定 kind：监工对话、判定脑，其余为工作进程 lane。
  static foldKindOf(lane: string): FoldKind {
    if (/^capitalist-chat-w[a-z0-9]+$/.test(lane)) return "supervisor_chat";
    if (/^capitalist-brain/.test(lane)) return "brain_lane";
    return "worker_lane";
  }


// 派单 id 反推所属工作进程 lane：`19-1` → `capitalist-19`。
  static laneOfDispatchId(id: string): string {
    const raw = String(id ?? "").trim().replace(/^d-/i, "");
    const no = /^\d+/.exec(raw)?.[0] ?? "";
    return no ? `capitalist-${no}` : "";
  }

  static foldIdOf(lane: string, gen: number): string {
    return `${lane}:${gen}`;
  }
}
