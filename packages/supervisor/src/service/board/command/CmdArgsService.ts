/** 命令入参校验：将界面传来的未知值收敛成字符串、命令 ID 与截图路径。 */

import {ParseUtils} from "../../../kernel/util/ParseUtils";
import {ShotRef} from "../../../model/message/MessagesModel";
import {API_CODE, ApiError} from "../../../kernel/Errors";

export class CmdArgsService {
  private static instance: CmdArgsService | null = null;

  static of(): CmdArgsService {
    return (CmdArgsService.instance ??= new CmdArgsService());
  }

  asCommandText(v: unknown): string {
    return ParseUtils.asText(v) ?? "";
  }

  rejectCommand(msg: string): never {
    throw new ApiError(API_CODE.bad_request, msg);
  }

  // 命令里的编号：形态判定交给 `asId`，本层仅增加一条长度上限（超长的不可能是编号）。
  asCommandId(v: unknown, name: string): string | null {
    const s = ParseUtils.asId(v);
    if (!s) return null;
    return s.length > 80 ? null : s;
  }

  pickShots(picks: number[] | undefined, own: string[], shots: readonly ShotRef[]): string[] {
    if (!picks) return own;
    if (picks.length === 0) return [];
    const byIndex = new Map(shots.map((s) => [s.index, s.path] as const));
    const hit = [...new Set(picks.map((n) => byIndex.get(n)).filter((p): p is string => Boolean(p)))];
    return hit.length ? hit : own;
  }

  // 命令前置校验：会话键与分片均未给出，说明用户未指定目标。
  missingTarget(thread: string, shard: string): boolean {
    return !thread && !shard;
  }

}
