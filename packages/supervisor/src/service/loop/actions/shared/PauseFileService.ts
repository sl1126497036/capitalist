/** 暂停文件的写入与清除：暂停与恢复均使用 `PauseModel` 的同一对函数，文件与派单标记必须保持一致。
 *  本模块只补进程控制所需的结果形状，不自行拼标记字段。 */

import {PauseService} from "../../PauseService";

export class PauseFileService {
  private static instance: PauseFileService | null = null;

  static of(): PauseFileService {
    return (PauseFileService.instance ??= new PauseFileService());
  }

  writePauseFile(root: string, reason: string, by: string) {
    return PauseService.of().pauseAll(root, by, reason);
  }

  clearPauseFile(root: string, by: string): { ok: boolean; error?: string } {
    const r = PauseService.of().resumeAll(root, by);
    return {ok: r.ok, ...(r.error === undefined ? {} : {error: r.error})};
  }
}
