/** 工作进程的文件写入动作：日志、说明、启动脚本。
 *  路径由调用方给出，这里只负责建目录、写与读大小，将 `node:fs` 与 service 隔离。 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync
} from "node:fs";
import {dirname} from "node:path";

export class WorkerFilesModel {
  private static instance: WorkerFilesModel | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): WorkerFilesModel {
    return (WorkerFilesModel.instance ??= new WorkerFilesModel());
  }

  // 路径存在与否；只判存在，不区分文件与目录。
  exists(path: string): boolean {
    return existsSync(path);
  }

  // 建父目录，已存在时静默通过。
  ensureDir(path: string): void {
    mkdirSync(path, {recursive: true});
  }

  // 建目录并创建空文件，保留已有内容。日志先写入文件，后面才能按大小判定是否有输出。
  touch(path: string): void {
    mkdirSync(dirname(path), {recursive: true});
    const fd = openSync(path, "a");
    closeSync(fd);
  }

  // 整份覆盖写入。调用方负责传入完整正文，不做追加。
  write(path: string, text: string): void {
    mkdirSync(dirname(path), {recursive: true});
    writeFileSync(path, text, "utf8");
  }

  // 追加写入，供日志流分队使用。写失败直接抛出，由调用方决定是否忽略。
  append(path: string, chunk: string | Buffer): void {
    appendFileSync(path, chunk);
  }

  // 读整份文本；无法读取时返回空串，调用方按"无日志"处理。
  read(path: string): string {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  }

  // 文件字节数；无法读取时按 0 处理，静默自检根据字节数判断日志是否已有正文。
  size(path: string): number {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  }
}
