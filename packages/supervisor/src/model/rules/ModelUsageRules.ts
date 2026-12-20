import {Scan, ModelUsage} from "../usage/LogScanModel";
import {TextTallyRules} from "../rules/TextTallyRules";
import {closeSync, openSync, readSync, statSync} from "node:fs";

const LIMITS = Object.freeze({scanCacheMax: 512});

export class ModelUsageRules {
  private static instance: ModelUsageRules | null = null;

  static of(): ModelUsageRules {
    return (ModelUsageRules.instance ??= new ModelUsageRules());
  }

  // 从模型 id 提取版本段：`deepseek-v4.1-flash` -> `v4.1-flash`。
  modelVersion(model: string): string {
    const s = model.trim();
    if (!s) return "";
    const cut = s.search(/[-_/ ]/);
    return cut > 0 ? s.slice(cut + 1) : "";
  }

  modelsOf(raw: unknown): Record<string, ModelUsage> {
    const out: Record<string, ModelUsage> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const r = v as Record<string, unknown>;
      out[k] = {
        input_tokens: TextTallyRules.of().num(r.inputTokens),
        output_tokens: TextTallyRules.of().num(r.outputTokens),
        cache_read_tokens: TextTallyRules.of().num(r.cacheReadInputTokens),
        cache_write_tokens: TextTallyRules.of().num(r.cacheCreationInputTokens),
        context_window: TextTallyRules.of().num(r.contextWindow),
        max_output_tokens: TextTallyRules.of().num(r.maxOutputTokens),
      };
    }
    return out;
  }

  // 按后缀 `/contextUsed` 匹配 `_meta` 中的上下文数值，不绑定厂商前缀。
  contextUsedOf(meta: unknown): number | null {
    if (!meta || typeof meta !== "object") return null;
    for (const [k, v] of Object.entries(meta as Record<string, unknown>)) {
      if (k.endsWith("/contextUsed")) return TextTallyRules.of().num(v);
    }
    return null;
  }

  /**
   * 提取分阶段计费上报中的实际模型。codebuddy 系列宿主将其放在
   * `_meta["<vendor>/turnUsage"].stage.model`。此处不写死厂商键名，而是遍历 `_meta`
   * 查找含 `stage.model` 的对象；宿主不存在该结构时返回空串。
   */
  stageModelOf(meta: unknown): string {
    if (!meta || typeof meta !== "object") return "";
    for (const v of Object.values(meta as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const stage = (v as Record<string, unknown>).stage;
      if (!stage || typeof stage !== "object") continue;
      const model = TextTallyRules.of().str((stage as Record<string, unknown>).model);
      if (model) return model;
    }
    return "";
  }
}
