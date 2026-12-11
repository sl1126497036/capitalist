/**
 * 红线判定：将守卫的正则应用到一段文本上，给出放行、告警或拦截。
 * 结果须与归档侧 Python 实现一致：`requires: "url"` 前置、大小写不敏感 `skip_if`、片段前后各 30 字符、`defer` 不计严重度、次序 BLOCK > NEED_USER > WARN。
 */

import type {GateResult, RedlineHit} from "../../kernel/Types";
import type {Policy} from "../policy/PolicyModel";

// 红线级别的严格度排序，用于“多条命中取最严”。
const LEVEL_RANK: Record<string, number> = {BLOCK: 3, NEED_USER: 2, WARN: 1};

export class PolicyGateRules {
  private static instance: PolicyGateRules | null = null;

  static of(): PolicyGateRules {
    return (PolicyGateRules.instance ??= new PolicyGateRules());
  }


  /**
   * 红线预检。带 `defer` 的红线只识别动作类型，不参与最严级别计算，否则识别到删除就会直接拦截，使路径判定失效。
   * @returns 判定结果与命中的红线列表；`skip_if` 正则非法时按“不跳过”处理。
   */
  evaluate(policy: Policy, text: string): GateResult {
    const src = String(text ?? "");
    const hits: RedlineHit[] = [];
    const hasUrl = /[A-Za-z][A-Za-z0-9+.\-]*:\/\//.test(src);

    for (const r of policy.redlines) {
      if (!r.id) continue;

      // 只作用于对外请求的红线：同一个词出现在本机命令里不构成证据
      if ((r as { requires?: string }).requires === "url" && !hasUrl) continue;

      // 只读类检查（如 grep 一个文件）不应触发内容类规则
      const skipIf = (r as { skip_if?: string }).skip_if;
      if (skipIf) {
        try {
          if (new RegExp(skipIf, "i").test(src)) continue;
        } catch {
          // skip_if 写错时按“不跳过”处理，允许重复判定。
        }
      }

      const rx = policy.compiled.get(r.id);
      if (!rx) continue;
      const m = rx.exec(src);
      if (!m) continue;

      const start = Math.max(0, m.index - 30);
      const end = Math.min(src.length, m.index + m[0].length + 30);
      const hit: RedlineHit = {
        id: r.id,
        level: r.level || "WARN",
        label: r.label || r.id,
        snippet: src.slice(start, end).replace(/\n/g, " "),
      };
      const defer = (r as { defer?: string }).defer;
      if (defer) hit.defer = defer;
      hits.push(hit);
    }

    let worst = 0;
    for (const h of hits) {
      if (h.defer) continue;
      worst = Math.max(worst, LEVEL_RANK[h.level] ?? 1);
    }
    const decision: GateResult["decision"] =
      worst >= 3 ? "BLOCK" : worst === 2 ? "NEED_USER" : worst === 1 ? "PASS_WITH_WARN" : "PASS";

    return {decision, hits};
  }


  /**
   * 该红线的“正确做法”。
   *
   * @returns 红线 `fix` 字段的文本；该红线不存在或未写 `fix` 时返回中性说明，不臆造领域表述。
   */
  redlineFix(policy: Policy, id: string): string {
    const r = policy.redlines.find((x) => x.id === id);
    return r?.fix || "改用不越界的做法；不确定时用 capitalist ask 由监工裁决。";
  }


  // FNV-1a 内容哈希：用于判重，开销低于整段比对，且对内容变化敏感。
  hashContent(raw: string): string {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < raw.length; i += 1) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return `${h.toString(16)}:${raw.length}`;
  }
}
