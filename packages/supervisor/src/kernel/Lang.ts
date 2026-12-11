// 终端输出语言：默认英文，`CAPITALIST_LANG=zh` 时使用中文。只影响终端输出，不改记录、守卫与日志字段。

const RAW = String(process.env.CAPITALIST_LANG ?? "en").trim().toLowerCase();


// 是否使用中文输出。
export const useZh = RAW === "zh" || RAW.startsWith("zh-");

export class Lang {
  private static instance: Lang | null = null;

  static of(): Lang {
    return (Lang.instance ??= new Lang());
  }

  // 按当前语言取一条文案。
  t(en: string, zh: string): string {
    return useZh ? zh : en;
  }
}
