/** 版本号唯一来源：包根 `package.json`。`--version`、帮助抬头、看板「关于」、安装横幅均由此派生，不再各自写字面量。
 *  读不到时返回空串，只影响展示、不阻断命令。置于 `model/` 顶层：适配层不能为了展示字符串引用 API 层。 */

import {readFileSync} from "node:fs";
import {join} from "node:path";

export class VersionModel {
  private static instance: VersionModel | null = null;

  static of(): VersionModel {
    return (VersionModel.instance ??= new VersionModel());
  }

  readVersion(): string {
    try {
      const raw = readFileSync(join(__dirname, "..", "..", "package.json"), "utf8");
      const v = (JSON.parse(raw) as { version?: unknown }).version;
      return typeof v === "string" ? v : "";
    } catch {
      return "";
    }
  }
}


// `capitalist --version` 打印的版本号。
export const VERSION = VersionModel.of().readVersion();
