// 看板进程登记（`.capitalist/board.pid`）：只读写整份记录，回收判断在 Service。

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {board as boardLoc} from "./PathLayoutModel";

// 端口占用回收需要三项全部匹配：`pid` + `port` + `root`。
export interface BoardPidRecord {
  pid: number;
  port: number;
  root: string;
  at: string;
}

export class BoardPidModel {
  private static instance: BoardPidModel | null = null;

  static of(): BoardPidModel {
    return (BoardPidModel.instance ??= new BoardPidModel());
  }

  // 读登记；文件不存在或损坏时返回 null。
  readBoardPid(root: string): BoardPidRecord | null {
    return JsonFileUtils.of().readJson<BoardPidRecord | null>(boardLoc.pid(root), null);
  }

  // 整份写登记。写入失败时抛出异常：调用方据此决定是否忽略。
  writeBoardPid(root: string, rec: BoardPidRecord): void {
    JsonFileUtils.of().writeJson(boardLoc.pid(root), rec);
  }

  // 删除登记。
  clearBoardPid(root: string): void {
    JsonFileUtils.of().forgetJson(boardLoc.pid(root));
  }
}
