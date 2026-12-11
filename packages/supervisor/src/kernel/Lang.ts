// 终端输出语言：默认英文，`CAPITALIST_LANG` 以 `zh` 开头时使用中文。只影响终端输出，不改记录、守卫与日志字段。
//
// 安装器还要按系统语言选语言：`cap install -cn` / `-en` 显式指定，未指定时依次取 `CAPITALIST_LANG`、
// 系统语言，都取不到用英文。其余命令仅在显式给 `--lang`（含 `-cn` / `-en`）时调用 `select`；
// 未给定时仍只认环境变量。

export type LangCode = "en" | "zh";

export class Lang {
  private static instance: Lang | null = null;

  // 已选定的语言；null 表示未选定，按环境变量判定。
  private code: LangCode | null = null;

  static of(): Lang {
    return (Lang.instance ??= new Lang());
  }

  /* 定下本进程的输出语言：显式取值 > `CAPITALIST_LANG` > 系统语言 > 英文。
   *  安装器总调用（未给开关时按系统语言定）；其余命令只在给了 `--lang`（含 `-cn` / `-en`）时调用。 */
  select(explicit?: string | null): void {
    this.code = this.pick(explicit) ?? this.envCode() ?? this.systemCode() ?? "en";
  }

  // 按当前语言取一条文案。
  t(en: string, zh: string): string {
    return this.current() === "zh" ? zh : en;
  }

  // 当前输出语言：显式选定优先，其次环境变量，默认英文。
  private current(): LangCode {
    return this.code ?? this.envCode() ?? "en";
  }

  // 命令行取值：`cn` 或 `zh` 开头判为中文，`en` 开头判为英文，其他写法视为未指定。
  private pick(explicit?: string | null): LangCode | null {
    const raw = String(explicit ?? "").trim().toLowerCase();
    if (raw === "cn" || raw.startsWith("zh")) return "zh";
    if (raw.startsWith("en")) return "en";
    return null;
  }

  // 环境变量取值：设置后即由用户决定，非中文一律按英文。
  private envCode(): LangCode | null {
    const raw = String(process.env.CAPITALIST_LANG ?? "").trim().toLowerCase();
    if (!raw) return null;
    return raw.startsWith("zh") ? "zh" : "en";
  }

  /* 系统语言：`LC_ALL` / `LC_MESSAGES` / `LANG` 取第一个有值的，都没有时再用 ICU 的区域设置。
   *  只区分中英，其他语种按英文输出；三个变量在 Windows 与部分容器里为空。 */
  private systemCode(): LangCode | null {
    for (const key of ["LC_ALL", "LC_MESSAGES", "LANG"]) {
      const raw = String(process.env[key] ?? "").trim();
      if (!raw) continue;
      // `zh_CN.UTF-8`、`zh-CN@euro` 都只看语种段。
      return /^zh/i.test(raw.split(/[.@]/)[0] ?? "") ? "zh" : "en";
    }
    try {
      return /^zh/i.test(Intl.DateTimeFormat().resolvedOptions().locale) ? "zh" : "en";
    } catch {
      return null;
    }
  }
}
