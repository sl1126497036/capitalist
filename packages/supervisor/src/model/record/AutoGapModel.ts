/**
 * 自动补派开关：`.capitalist/config/auto-gap.json` 的唯一读写入口。
 *
 * 开启时，收尾复核发现缺口就直接补派；关闭时先询问用户。文件缺失或损坏按关闭处理。
 */

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {config} from "./PathLayoutModel";


// `.capitalist/config/auto-gap.json` 的内容。
export interface AutoGapFile {
  on: boolean;
  at: string;
  by: string;
}

export class AutoGapModel {
  private static instance: AutoGapModel | null = null;

  static of(): AutoGapModel {
    return (AutoGapModel.instance ??= new AutoGapModel());
  }

  // 开关文件的绝对路径：`<root>/.capitalist/config/auto-gap.json`。
  autoGapPath(root: string): string {
    return config.autoGap(root);
  }

  // 读开关；文件不存在或内容不是布尔时按关闭处理。
  read(root: string): boolean {
    const raw = JsonFileUtils.of().readJson<Partial<AutoGapFile> | null>(AutoGapModel.of().autoGapPath(root), null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    return raw.on === true;
  }

  // 写开关。由看板命令调用，调用方负责记录事件并答复用户。
  write(root: string, on: boolean): void {
    JsonFileUtils.of().writeJson(AutoGapModel.of().autoGapPath(root), {
      on,
      at: new Date().toISOString(),
      by: "user",
    });
  }
}
