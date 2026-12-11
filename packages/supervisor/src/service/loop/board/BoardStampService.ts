/**
 * 看板产物指纹：计算 dist 产物的构建标识与内容哈希，供判断看板是否需要重编译。
 */

import {createHash} from "node:crypto";
import {readFileSync, readdirSync, statSync} from "node:fs";
import {join} from "node:path";

export class BoardStampService {
  private static instance: BoardStampService | null = null;

  static of(): BoardStampService {
    return (BoardStampService.instance ??= new BoardStampService());
  }

  positiveMs(explicit: number | undefined, fromEnv: string | undefined, fallback: number): number {
    for (const v of [explicit, fromEnv === undefined ? undefined : Number(fromEnv)]) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.floor(v);
    }
    return fallback;
  }

  /**
   * 并行度说明。上限由用户设定，不与分片数取较小值，故只报告当前上限。
   * @param capacity 实际并行度
   * @param cap `--workers` 给出的上限
   */
  concurrencyLabel(capacity: number, cap: number): string {
    return `并行度 ${capacity}（上限 ${cap}）`;
  }

  // 看板编译产物目录 `dist/api/board/` 与 `dist/service/board/`；只认 dist，src 未构建时重新服务仍是旧产物。
  boardDistDirs(): string[] {
    const root = join(__dirname, "..", "..", "..");
    return [join(root, "api", "board"), join(root, "service", "board")];
  }

  /**
   * 当前看板产物的版本标识：全部文件 mtime 之和 + 文件数。构建整批重写产物，任一文件变化均会改变该总和，
   * 只读取目录，不将产物读入内存。
   *
   * 两个看板目录都要计入：热重载替换的是 `api/board` 与 `service/board` 两处产物，
   * 只统计入口目录时，仅改动服务层实现的构建不会改变指纹，热重载便不会触发。
   *
   * @returns 目录均读不到时返回 null，不参与重启判定。
   */
  boardBuildStamp(): { stamp: string; files: number } | null {
    let sum = 0;
    let files = 0;
    for (const dir of BoardStampService.of().boardDistDirs()) {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        try {
          const st = statSync(join(dir, name));
          if (!st.isFile()) continue;
          sum += st.mtimeMs;
          files += 1;
        } catch {
          // 单个文件读不到不影响整体判定。
        }
      }
    }
    return files === 0 ? null : {stamp: `${files}:${sum}`, files};
  }

  /**
   * `dist/model` 与 `dist/kernel` 下全部 `.js` 的内容指纹（sha1），判断本次构建是否改动 Model / kernel；
   * 两者已分目录，必须递归。热重载只换 `dist/service` / `dist/api` 下的模块，不动 Model 的共享可变状态，
   * 故 Model 或 kernel 一变就必须完整重启。
   * 按内容而非 mtime 判断：tsc 每次构建重写全部产物，mtime 必变，按 mtime 会禁止所有热重载。
   * @returns 两个目录均读不到或均为空时返回 null，按“无法判断”处理，不阻断热重载。
   */
  coreContentHash(): string | null {
    const root = join(__dirname, "..", "..", "..");
    const h = createHash("sha1");
    let files = 0;
    for (const dir of [join(root, "model"), join(root, "kernel")]) {
      let names: string[];
      try {
        names = readdirSync(dir, {recursive: true}).map(String).filter((n) => n.endsWith(".js")).sort();
      } catch {
        continue;
      }
      for (const n of names) {
        try {
          h.update(n);
          h.update(readFileSync(join(dir, n)));
          files += 1;
        } catch {
          // 单个文件读不到不影响整体判断。
        }
      }
    }
    return files === 0 ? null : h.digest("hex");
  }
}
