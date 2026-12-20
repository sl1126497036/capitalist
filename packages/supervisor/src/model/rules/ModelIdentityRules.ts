/**
 * 模型身份归一：比对请求传入宿主的模型 id 与宿主日志回报的实际模型 id。
 *
 * 宿主在不同位置输出的模型拼写可能不一致：启动参数与 `result.modelUsage` 键沿用请求拼写，
 * `assistant.message.model` 与 `turnUsage.stage.model` 采用运行时拼写（例如 `hy4flash-free`
 * 与 `hy4-flash-free`）；宿主还可能将已失效的免费别名静默解析为另一个付费模型（例如
 * `hy4free` 被解析为 `hy4std` 或 `hy4`）。
 *
 * 本类只负责身份判定与展示名归一，不生成启动参数；实际传入宿主的模型仍由 `ModelPolicyService` 决定。
 */

// 一致性状态。`unknown` 表示缺少请求值或实际值而无法判定，看板不产生告警。
export type ModelResolution = "matched" | "spelling_variant" | "substituted" | "unknown";

/**
 * 跨身份替换属于确定性的模型配置错误：重试同一请求模型，宿主仍会以相同方式解析，
 * 因此直接判定为失败，等待用户检查或更换模型，不进入重试裁决。看板消息、派单 note 与事件共用该常量。
 */
export const MODEL_SCHEDULE_FAILED_TEXT = "所选模型调度失败，请检查或更换模型";


export interface ModelIdentity {
  // 看板展示与上下文窗口取数使用的模型名，已归一
  model: string;
  // 请求模型 id，来自 `--model` 或派单固化模型；旧工作进程记录可能缺少该字段
  requested: string;
  // 宿主回报的实际展示名（归一前最后一个有效值），未回报时为空串
  observed: string;
  resolution: ModelResolution;
  // 跨身份替换时供看板消息与事件使用的中文说明；其余状态为空串
  notice: string;
}


export class ModelIdentityRules {
  private static instance: ModelIdentityRules | null = null;

  static of(): ModelIdentityRules {
    return (ModelIdentityRules.instance ??= new ModelIdentityRules());
  }

  /**
   * 生成比较键：去除厂商前缀与所有分隔符并转为小写，使 `hy4-flash-free`、`hy4flash-free`、
   * `Hy4_Flash.Free` 归为同一身份。点号一并移除，避免版本号中的点号干扰比较。
   */
  identityKey(name: unknown): string {
    let s = String(name ?? "").trim().toLowerCase();
    const slash = s.indexOf("/");
    if (slash >= 0) s = s.slice(slash + 1);
    return s.replace(/[\s\-_.]+/g, "");
  }

  sameIdentity(a: unknown, b: unknown): boolean {
    const ka = ModelIdentityRules.of().identityKey(a);
    const kb = ModelIdentityRules.of().identityKey(b);
    return ka.length > 0 && ka === kb;
  }

  classify(requested: string, observed: string): ModelResolution {
    const r = String(requested ?? "").trim();
    const o = String(observed ?? "").trim();
    if (!r || !o) return "unknown";
    if (o === r) return "matched";
    return ModelIdentityRules.of().sameIdentity(r, o) ? "spelling_variant" : "substituted";
  }

  /**
   * 从日志出现过的全部回报模型名中，找出与请求模型不属于同一身份的模型。
   * 拼写变体不视为替换；请求值缺失时无法判定，返回空数组。
   */
  substitutedModels(requested: string, observed: readonly string[]): string[] {
    const r = String(requested ?? "").trim();
    if (!r) return [];
    const out: string[] = [];
    for (const item of observed) {
      const o = String(item ?? "").trim();
      if (!o || o === r || ModelIdentityRules.of().sameIdentity(r, o)) continue;
      if (!out.includes(o)) out.push(o);
    }
    return out;
  }

  /**
   * 计算单条用量记录的模型身份。
   *
   * 拼写变体归一到请求 id：同一进程在运行阶段（仅有 stream 回报）与写出 result 之后
   * （`modelUsage` 键）保持展示名一致，避免名称反复变化。跨身份替换时保留实际回报模型名，
   * 因为计费与上下文窗口均归属于实际模型，不能继续按请求的免费别名展示。
   *
   * @param input.requested     工作进程记录中的请求模型，缺失时传空串。
   * @param input.observed      主回报模型名，即最后一条 assistant 或 result 主模型；init 阶段可由调用方用最早回报回退补全。
   * @param input.allObserved   主链路中出现过的其他模型名，仅在已判定为替换时补充进说明，不单独触发替换结论。
   * @param input.routedAliases 监工自定义的路由别名（如 `fast-model`）；使用别名后由宿主路由到具体模型属于预期行为，不告警。
   */
  resolve(input: {
    requested?: string;
    observed?: string;
    allObserved?: readonly string[];
    routedAliases?: readonly string[];
  }): ModelIdentity {
    const requested = String(input.requested ?? "").trim();
    const observed = String(input.observed ?? "").trim();
    const all = (input.allObserved ?? []).map((x) => String(x ?? "").trim()).filter(Boolean);
    const aliases = new Set(
      (input.routedAliases ?? []).map((x) => String(x ?? "").trim()).filter(Boolean),
    );

    if (!observed) {
      return {model: requested, requested, observed: "", resolution: "unknown", notice: ""};
    }
    if (!requested) {
      return {model: observed, requested: "", observed, resolution: "unknown", notice: ""};
    }
    // 监工自有的路由别名：日志出现具体模型时即按具体模型展示，这是设计内的路由行为，不视为替换。
    if (aliases.has(requested)) {
      return {model: observed, requested, observed, resolution: "matched", notice: ""};
    }

    // 是否替换仅由主回报模型 observed 决定：它代表实际生成与计费的模型。
    // allObserved 中的其他主链路 id 仅在已判定为替换时补充进说明，避免辅助模型键将正常会话误判为替换。
    const status = ModelIdentityRules.of().classify(requested, observed);
    if (status === "substituted") {
      const others = ModelIdentityRules.of()
        .substitutedModels(requested, all)
        .filter((m) => m !== observed);
      const tail = others.length
        ? `；日志中另出现 ${others.map((m) => `“${m}”`).join("、")}`
        : "";
      return {
        model: observed,
        requested,
        observed,
        resolution: "substituted",
        notice:
          `宿主实际使用的模型与请求不一致：请求模型“${requested}”，实际回报模型“${observed}”；` +
          `二者并非同一模型，计费与上下文窗口以实际模型为准${tail}`,
      };
    }

    if (status === "spelling_variant") {
      return {model: requested, requested, observed, resolution: "spelling_variant", notice: ""};
    }
    if (status === "matched") {
      return {model: requested, requested, observed, resolution: "matched", notice: ""};
    }
    return {model: observed, requested, observed, resolution: "unknown", notice: ""};
  }
}
