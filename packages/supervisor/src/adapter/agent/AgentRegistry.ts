// 注册表：注册表键到 impl 实例的映射，以及能力查询。

import {existsSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import type {HostId, HostImpl} from "./ContractGateway";
import {IMPL_LOADERS, ManifestGateway} from "./impl/ManifestGateway";

/**
 * 宿主 impl 注册表：清单键到 impl 实例，以及能力查询与环境推断。
 *
 * 缓存与 `--agent` 声明均是进程级状态，随注册表实例存在。
 */
export class AgentRegistry {
  private static instance: AgentRegistry | null = null;

  static of(): AgentRegistry {
    return (AgentRegistry.instance ??= new AgentRegistry());
  }

  // 已解析的 impl，按清单键缓存：清单读盘一次即可。
  private readonly cache = new Map<string, HostImpl>();
  // 监工启动时经 `--agent` 声明的宿主；null 表示未声明，按环境特征推断。
  // 显式声明优先于特征推断。
  private hostOverride: HostId | null = null;

  /**
   * 取一个 impl。未知 id 返回 null，不抛出异常。
   *
   * 清单键与 impl 自报的 id 必须相等，不相等时返回 null。入口对 null 给出可操作提示。
   */
  byId(id: string | null | undefined): HostImpl | null {
    if (!id) return null;
    const cached = this.cache.get(id);
    if (cached) return cached;
    const load = IMPL_LOADERS[id];
    if (!load) return null;
    const impl = load();
    if (impl.id !== id) return null;
    this.cache.set(id, impl);
    return impl;
  }

// 全量 impl。顺序等于清单声明顺序：调用方依赖稳定的列举顺序（探测回退、目录表输出），不按探测优先级重排。
  all(): HostImpl[] {
    return ManifestGateway.of().implIds().map((id) => this.byId(id)).filter((x): x is HostImpl => x !== null);
  }

// 宽松归一：忽略大小写与空白 / 下划线 / 连字符差异，也接受别名。
  normalize(input: unknown): HostId | null {
    const s = String(input ?? "")
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, "-");
    if (!s) return null;
    if (s in IMPL_LOADERS) return s;
    const hyphenless = s.replace(/-/g, "");
    for (const impl of this.all()) {
      for (const alias of impl.aliases) {
        const a = alias.toLowerCase().replace(/[\s_]+/g, "-");
        if (s === a || hyphenless === a.replace(/-/g, "")) return impl.id;
      }
    }
    return null;
  }

  /**
   * 与给定宿主同族的 impl，按清单顺序，不含自身。
   *
   * 同族的判据是 `family` 相等；未声明 `family` 的 impl 单独成族，不与其他宿主实现互换。
   */
  siblings(id: string | null | undefined): HostImpl[] {
    const self = this.byId(id);
    const fam = self?.family;
    if (!fam) return [];
    return this.all().filter((impl) => impl !== self && impl.family === fam);
  }

  /**
   * 回退 impl 的 id。清单里恰好有一个，测试对此有断言。
   */
  fallbackId(): HostId | null {
    return this.all().find((impl) => impl.fallback)?.id ?? null;
  }

// 能做 worker 的 impl，按自动探测优先级降序；不参与探测的排在最后。
  workerHosts(): HostImpl[] {
    return this.all()
      .filter((impl) => impl.worker)
      .sort((a, b) => (b.worker?.detectPriority ?? -1) - (a.worker?.detectPriority ?? -1));
  }

// 按工作进程宿主的取值取 impl。取值与注册表 id 可以不同（历史兼容面）。
  workerByKey(key: string | null | undefined): HostImpl | null {
    if (!key) return null;
    const k = key.trim().toLowerCase();
    // 经 aliases 归一：旧任务根里可能记过宿主的曾用名（旧 worker key），改名后仍要能读回。
    const id = this.normalize(k);
    for (const impl of this.all()) {
      if (!impl.worker) continue;
      if (impl.worker.key === k || impl.id === k || (id !== null && impl.id === id)) return impl;
    }
    return null;
  }


}
