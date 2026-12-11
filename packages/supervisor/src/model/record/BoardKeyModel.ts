// 看板访问 key 的保存位置（`.capitalist/board.key`）：读写整份文件，生成与校验在 API 层。

import {mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {dirname} from "node:path";
import {board as boardLoc} from "./PathLayoutModel";

export class BoardKeyModel {
  private static instance: BoardKeyModel | null = null;

  static of(): BoardKeyModel {
    return (BoardKeyModel.instance ??= new BoardKeyModel());
  }

  // key 文件路径。
  boardKeyPath(root: string): string {
    return boardLoc.key(root);
  }

  // 读已保存的 key；文件不存在或无法读取时返回空串。
  readBoardKey(root: string): string {
    try {
      return readFileSync(this.boardKeyPath(root), "utf8").trim();
    } catch {
      return "";
    }
  }

  // 写 key（带结尾换行）。目录按需创建；写入失败不抛异常，调用方内存中仍保留本次 key。
  writeBoardKey(root: string, key: string): void {
    const p = this.boardKeyPath(root);
    try {
      mkdirSync(dirname(p), {recursive: true});
      writeFileSync(p, `${key}\n`, "utf8");
    } catch {
      // 写入失败不抛异常
    }
  }
}
