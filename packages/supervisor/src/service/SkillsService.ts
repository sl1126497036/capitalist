/** 宿主的技能清单：看板下拉、监工对话层、工作进程提示词都从这里取，规则唯一。
 *  两个来源——`<任务根|家目录>/<configDir>/skills/<名>/SKILL.md`（用户自行放置），以及
 *  `<家目录>/<configDir>/plugins/cache/<市场>/<插件>/<版本>/SKILL.md`（插件市场，同插件多版本仅取最近更新的版本）。
 *  路径按宿主 `configDir` 展开，不硬编码；通用（fallback）条目不参与，`.capitalist` 不对应真实宿主目录。 */

import {existsSync, readdirSync, readFileSync, statSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";


import {AgentRegistry} from "../adapter/agent/AgentRegistry";


// 本文件的阈值；调整参数仅在此处修改。
const LIMITS = Object.freeze({
  // 清单上限。看板下拉、监工提示词与工作进程提示词共用。
  skillLimit: 200,
  // 说明取用长度：足以判断相关性，又不会挤占清单。
  skillDescLimit: 42,
});


export interface SkillEntry {
  // 技能名，取自目录名，去除插件包的 `skill-` 前缀。
  name: string;
  // 技能所在目录。
  dir: string;
  // SKILL.md 的绝对路径。
  path: string;
  // frontmatter 的一行说明，缺失时为空串。
  desc: string;
}


// 只读白名单根。分两类：技能目录下直接放行；插件缓存下仍须确认在技能包内。
export interface SkillAllowRoots {
  // 各宿主 `skills/` 目录，项目级与用户级。
  skills: string[];
  // 各宿主插件缓存目录，用户级。插件缓存下的技能包才放行。
  cache: string[];
}

export class SkillsService {
  private static instance: SkillsService | null = null;

  static of(): SkillsService {
    return (SkillsService.instance ??= new SkillsService());
  }

  // 各宿主的技能目录与插件缓存目录，相对配置根。
  hostRoots(): { skills: string; cache: string }[] {
    return AgentRegistry.of().all()
      .filter((impl) => !impl.fallback && Boolean(impl.configDir))
      .map((impl) => ({
        skills: join(impl.configDir, "skills"),
        cache: join(impl.configDir, "plugins", "cache"),
      }));
  }

  /**
   * 只读白名单根：各宿主技能目录与插件缓存，覆盖项目级与用户级。
   *
   * 规则取自 registry 的 `configDir`，新增宿主自动纳入，不额外硬编码目录名。
   * 项目级使用任务根拼接，用户级使用家目录；插件缓存仅有用户级：插件市场安装于家目录下。
   */
  skillAllowRoots(root: string): SkillAllowRoots {
    const skills: string[] = [];
    const cache: string[] = [];
    for (const r of SkillsService.of().hostRoots()) {
      skills.push(join(root, r.skills));
      skills.push(join(homedir(), r.skills));
      cache.push(join(homedir(), r.cache));
    }
    const norm = (list: string[]): string[] =>
      [...new Set(list.map((p) => p.replace(/\\/g, "/")))];
    return {skills: norm(skills), cache: norm(cache)};
  }

  /**
   * 取技能的一行说明。
   *
   * 只读 frontmatter 的 `description`，不解析正文；缺失时返回空串。
   */
  skillSummary(file: string): string {
    try {
      const head = readFileSync(file, "utf8").slice(0, 4000);
      const m = /^description:\s*(.+)$/m.exec(head);
      if (!m) return "";
      const d = String(m[1]).trim().replace(/^["']|["']$/g, "");
      // 多行描述以 YAML 块标记开头，正文在后续缩进行，不在此处提取。
      if (/^[>|][+-]?$/.test(d)) return "";
      return d.length > LIMITS.skillDescLimit ? `${d.slice(0, LIMITS.skillDescLimit)}…` : d;
    } catch {
      return "";
    }
  }

  // 插件包目录名去除 `skill-` 前缀：列表中按能力名展示，不按包名。
  private bareName(dirName: string): string {
    return dirName.startsWith("skill-") ? dirName.slice("skill-".length) : dirName;
  }

  /**
   * 备份与历史目录不是可用技能。
   *
   * 安装升级与手工备份常原地保留一份（`supervisor.bak-20261109`、`thesis-writer-backup-v1.0.0`），
   * 列入清单会使用户选到不再维护的旧副本。
   */
  private isBackupName(name: string): boolean {
    return /(^|[._-])(bak|backup|old|stale)([._-]|$)/i.test(name);
  }

  // 插件目录下最近更新的 SKILL.md；兼容 `SKILL.md` 直接位于插件目录的情形。
  private latestSkillFile(dir: string): string | null {
    const direct = join(dir, "SKILL.md");
    if (existsSync(direct)) return direct;
    let subs: string[] = [];
    try {
      subs = readdirSync(dir);
    } catch {
      return null;
    }
    let best: string | null = null;
    let bestTime = -1;
    for (const s of subs) {
      const file = join(dir, s, "SKILL.md");
      if (!existsSync(file)) continue;
      let t = 0;
      try {
        t = statSync(file).mtimeMs;
      } catch {
        continue;
      }
      if (t > bestTime) {
        bestTime = t;
        best = file;
      }
    }
    return best;
  }

  // 插件缓存里的技能：每个插件一项，取最近更新的版本。
  private cachedPluginSkills(roots: { cache: string }[]): SkillEntry[] {
    const out: SkillEntry[] = [];
    for (const root of roots) {
      const cache = join(homedir(), root.cache);
      let markets: string[] = [];
      try {
        markets = readdirSync(cache);
      } catch {
        continue;
      }
      for (const market of markets) {
        const marketDir = join(cache, market);
        let plugins: string[] = [];
        try {
          plugins = readdirSync(marketDir);
        } catch {
          continue;
        }
        for (const plugin of plugins) {
          const dir = join(marketDir, plugin);
          const file = SkillsService.of().latestSkillFile(dir);
          if (!file) continue;
          out.push({
            name: SkillsService.of().bareName(plugin),
            dir,
            path: file,
            desc: SkillsService.of().skillSummary(file)
          });
        }
      }
    }
    return out;
  }

  /**
   * 列出可用技能。
   *
   * 只返回路径与一行说明，正文由调用方按需读取。监工自身的操作手册不下发：
   * 这是监工的运行说明，不是派单内容。
   * 同名技能按出现顺序取首个：项目级先于用户级，技能目录先于插件缓存。
   */
  listSkills(root: string): SkillEntry[] {
    const roots = SkillsService.of().hostRoots();
    const dirs = [...roots.map((r) => join(root, r.skills)), ...roots.map((r) => join(homedir(), r.skills))];
    const seen = new Set<string>();
    const seenName = new Set<string>();
    const out: SkillEntry[] = [];

    const take = (name: string, dir: string, path: string): void => {
      if (name === "capitalist" || !name) return;
      if (SkillsService.of().isBackupName(name)) return;
      if (seen.has(path) || seenName.has(name)) return;
      seen.add(path);
      seenName.add(name);
      out.push({name, dir, path, desc: SkillsService.of().skillSummary(path)});
    };

    for (const dir of dirs) {
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const n of names) {
        const file = join(dir, n, "SKILL.md");
        if (!existsSync(file)) continue;
        take(n, dir, file);
      }
    }

    for (const s of SkillsService.of().cachedPluginSkills(roots)) take(s.name, s.dir, s.path);

    return out.sort((a, b) => a.name.localeCompare(b.name)).slice(0, LIMITS.skillLimit);
  }

  // 按名字获取单个技能；名字不存在时返回空值。
  findSkill(root: string, name: string): SkillEntry | null {
    const want = String(name || "").trim();
    if (!want) return null;
    return SkillsService.of().listSkills(root).find((s) => s.name === want) ?? null;
  }
}
