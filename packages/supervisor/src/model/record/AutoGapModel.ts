/**
 * 自动补派模式：`.capitalist/config/auto-gap.json` 的唯一读写入口。
 * 分三个选项：不补派、按指定轮次补派、无限制；复核时读取，文件缺失或损坏按不补派处理。
 */

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {config} from "./PathLayoutModel";


// 模式取值：`off` 不补派，`limited` 按指定轮次补派，`unlimited` 无限制。
export type AutoGapMode = "off" | "limited" | "unlimited";

// `.capitalist/config/auto-gap.json` 的内容；`rounds` 仅在 limited 模式下使用。
export interface AutoGapSetting {
  mode: AutoGapMode;
  rounds: number;
}

// 旧版文件只存 `on`，新版存 `mode` 与 `rounds`。
interface AutoGapFile extends Partial<AutoGapSetting> {
  on?: boolean;
}

export class AutoGapModel {
  // 轮次上限：命令校验与看板数字框共用同一个上限。
  static readonly MAX_ROUNDS = 99;

  private static instance: AutoGapModel | null = null;

  static of(): AutoGapModel {
    return (AutoGapModel.instance ??= new AutoGapModel());
  }

  // 配置文件的绝对路径：`<root>/.capitalist/config/auto-gap.json`。
  autoGapPath(root: string): string {
    return config.autoGap(root);
  }

  // 读取补派配置；文件缺失、损坏或模式无法识别时按不补派处理。
  read(root: string): AutoGapSetting {
    const raw = JsonFileUtils.of().readJson<unknown>(AutoGapModel.of().autoGapPath(root), null);
    return AutoGapModel.of().settingOf(raw);
  }

  /**
   * 取本批可用的补派上限：不补派为 0，无限制为 Infinity，指定轮次取设定值，超出上限时截断。
   * 复核时用该数值与本批已补轮次比较，判断本轮能否直接补派。
   */
  limitOf(setting: AutoGapSetting): number {
    if (setting.mode === "unlimited") return Number.POSITIVE_INFINITY;
    if (setting.mode === "limited") {
      return Math.min(AutoGapModel.MAX_ROUNDS, Math.max(1, Math.trunc(setting.rounds)));
    }
    return 0;
  }

  // 写入补派配置。由看板命令调用，调用方负责记录事件并答复用户。
  write(root: string, setting: AutoGapSetting): void {
    JsonFileUtils.of().writeJson(AutoGapModel.of().autoGapPath(root), {
      mode: setting.mode,
      rounds: setting.rounds,
      at: new Date().toISOString(),
      by: "user",
    });
  }

  // 解析配置内容：旧版 `on: true` 按补派 1 轮换算。
  private settingOf(raw: unknown): AutoGapSetting {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {mode: "off", rounds: 0};
    const r = raw as AutoGapFile;
    if (r.mode === "unlimited") return {mode: "unlimited", rounds: 0};
    if (r.mode === "limited") {
      const rounds = Math.trunc(Number(r.rounds));
      if (!Number.isSafeInteger(rounds) || rounds < 1) return {mode: "off", rounds: 0};
      // 手写配置可能超出看板范围，读入时按上限截断，判定结果与界面显示一致。
      return {mode: "limited", rounds: Math.min(AutoGapModel.MAX_ROUNDS, rounds)};
    }
    if (r.mode === "off") return {mode: "off", rounds: 0};
    return r.on === true ? {mode: "limited", rounds: 1} : {mode: "off", rounds: 0};
  }
}
