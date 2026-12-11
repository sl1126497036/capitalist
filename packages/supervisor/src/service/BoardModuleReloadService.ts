/** 看板产物的模块缓存管理：热重载只替换 `api/board` 与 `service/board` 两处产物——这两处为看板自身代码。
 *  `model`、`kernel` 与循环侧共用模块保持启动时的版本：两侧共同引用这些模块，清理会使同一份状态出现两个实例，
 *  其中 Model 的可变状态分裂后，loop 与 board 将各写入一份。因此共享模块本次构建若有改动，热重载得到的是
 *  “新看板 + 旧共享模块”，此类构建与 Model 改动相同，需要重启监工，不由本函数处理。 */

import {join, sep} from "node:path";

export class BoardModuleReloadService {
  private static instance: BoardModuleReloadService | null = null;

  static of(): BoardModuleReloadService {
    return (BoardModuleReloadService.instance ??= new BoardModuleReloadService());
  }

  /**
   * 看板代码所在的两个产物目录：HTTP 入口与业务实现。
   *
   * 本文件在 `dist/service/` 下，入口是同级的 `../api/board`，实现是 `./board`。
   */
  private boardDirs(): string[] {
    return [join(__dirname, "..", "api", "board"), join(__dirname, "board")];
  }

  /**
   * 清除看板模块的 require 缓存，下一次 `import BoardServer` 才会重新执行看板代码。
   *
   * 判据为“真实产物路径落在两个看板目录下”：按目录前缀判定，前缀末尾补上 `sep`，避免将 `board-web`
   * 此类同前缀目录计入。“入口文件 + 向上收集子模块”的做法依赖单文件产物布局；看板拆成目录后
   * 入口无法解析，清理会失效。
   *
   * @returns 已清理的模块数，调用方可用于日志与判定。
   */
  clearBoardModuleCache(): number {
    const dirs = BoardModuleReloadService.of().boardDirs().map((d) => d + sep);
    let cleared = 0;
    for (const id of Object.keys(require.cache)) {
      if (!dirs.some((d) => id.startsWith(d))) continue;
      delete require.cache[id];
      cleared += 1;
    }
    return cleared;
  }
}
