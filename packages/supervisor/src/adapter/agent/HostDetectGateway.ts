import {existsSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import type {HostId, HostImpl} from "./ContractGateway";
import {AgentRegistry} from "./AgentRegistry";

export class HostDetectGateway {
  private static instance: HostDetectGateway | null = null;

  static of(): HostDetectGateway {
    return (HostDetectGateway.instance ??= new HostDetectGateway());
  }

  // 监工启动时经 `--agent` 声明的宿主；null 表示未声明，按环境特征推断。
  private hostOverride: HostId | null = null;

  // 家目录下已存在的宿主配置目录（绝对路径，可直接用于 fs）。
  existingDirs(): Array<{ id: HostId; dir: string; label: string }> {
    const out: Array<{ id: HostId; dir: string; label: string }> = [];
    for (const impl of AgentRegistry.of().all()) {
      const full = join(homedir(), impl.configDir);
      if (existsSync(full)) out.push({id: impl.id, dir: full, label: impl.label});
    }
    return out;
  }

  /**
   * 推断宿主：按各 impl 的 `hook.guessPriority` 降序，命中第一个存在的配置目录。
   *
   * 排序由 impl 声明。只在 `--agent` 缺失时使用，不抛出异常。均未命中时返回回退 impl 的 id；
   * 清单里没有回退项时返回 null，由调用方决定如何报错。
   */
  detect(): HostId | null {
    const ranked = AgentRegistry.of().all()
      .filter((impl) => impl.hook.guessPriority !== undefined)
      .sort((a, b) => (b.hook.guessPriority ?? 0) - (a.hook.guessPriority ?? 0));
    for (const impl of ranked) {
      if (existsSync(join(homedir(), impl.configDir))) return impl.id;
    }
    return AgentRegistry.of().fallbackId();
  }

  // 设定（或清除）显式声明的宿主；只影响本进程，不写环境。
  setHostOverride(id: HostId | null): void {
    this.hostOverride = id;
  }

  // 当前是否由 `--agent` 显式指定过。
  hostOverrideOf(): HostId | null {
    return this.hostOverride;
  }

  /**
   * 当前宿主：监工运行所在的宿主。
   *
   * 显式声明优先；其次逐条比对各 impl 声明的 `hostEnv`，宿主注入的环境变量比配置目录更准确。
   * 带 `contains` 的特征优先于“存在即命中”：同族宿主共用一个变量时，按更具体的特征判定；均无法判定时回落到 {@link detect}。
   *
   * 返回值决定工作进程所属的产品族；跨族选用会借用另一产品线的登录态。
   */
  currentHost(): HostId | null {
    if (this.hostOverride) return this.hostOverride;
    let fallback: HostId | null = null;
    for (const impl of AgentRegistry.of().all()) {
      for (const hint of impl.hostEnv ?? []) {
        const value = String(process.env[hint.name] ?? "")
          .trim()
          .toLowerCase();
        if (!value) continue;
        if (hint.contains === undefined) {
          if (fallback === null) fallback = impl.id;
        } else if (value.includes(hint.contains.toLowerCase())) {
          return impl.id;
        }
      }
    }
    return fallback ?? this.detect();
  }

  // 面向路径派生的目录表：id / 家目录下的配置目录名 / 展示名。
  dirs(): Array<{ id: HostId; dir: string; label: string }> {
    return AgentRegistry.of().all().map((impl) => ({id: impl.id, dir: impl.configDir, label: impl.label}));
  }
}
