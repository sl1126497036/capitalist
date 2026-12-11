// 腾讯系宿主（CodeBuddy / WorkBuddy）的模型策略。
const TENCENT_MODEL_POLICY = {
  // 默认模型：未显式指定，或指定模型在禁用名单中时使用。
  default: "deepseek-v4.1-flash",
  /**
   * 禁用名单。
   *
   * 禁止名单曾硬编码一批模型名（glm-5.3 系列、hy 系列、xiaomi、minimax 别名等），
   * 与宿主 `--model` 清单冲突，面板选定后会被静默换回默认模型。
   * 判定改由宿主承担：传入后可用的模型直接使用，其余交由 `model_fallback` 回退链路处理。
   *
   * `fast-model` 一类路由别名不在此处拦截：设计意图是让宿主自行决定用哪个模型。
   */
  deny: [] as string[],
} as const;

export {TENCENT_MODEL_POLICY};
