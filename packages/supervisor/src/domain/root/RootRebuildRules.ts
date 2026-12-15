/** 重建任务根的归档时间戳规则。
 *
 * 时间戳格式为月日时分各两位（12 月 14 日 20:27 → `12142027`），用于拼接归档目录名 `.capitalist_12142027`。
 * 时间戳由界面在打开弹窗时生成，展示的目录名即最终目录名；这里只校验格式、生成当前值，不修改调用方传入的值。 */

export class RootRebuildRules {
  private static instance: RootRebuildRules | null = null;

  static of(): RootRebuildRules {
    return (RootRebuildRules.instance ??= new RootRebuildRules());
  }

  isValidStamp(stamp: string): boolean {
    return /^\d{8}$/.test(stamp);
  }

  /**
   * 当前时间戳，供命令行未指定 `--stamp` 时使用。
   *
   * 看板不使用此方法：界面在打开弹窗时生成一次并展示给用户，后端只接收，不重新计算。
   */
  stampOf(now = new Date()): string {
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}`;
  }
}