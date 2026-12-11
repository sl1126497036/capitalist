/** 守卫名的语义判定：区分用户自写守卫与引擎内置判定。只接收守卫名、不接收守卫对象——
 *  调用方通常只有 `state.policy` 字符串，为一次判定而回读守卫文件代价过高，故不依赖 `PolicyModel` 的加载流程。 */

// 引擎自带的默认守卫名：未指定守卫时采用，只含通用红线与本机边界。
const DEFAULT_POLICY_NAME = "minimal";


// 调度层的容器键：不对应具体任务，只有记录，无用户声明的边界。
const CONTAINER_POLICY_NAME = "generic";

export class CustomPolicyRules {
  private static instance: CustomPolicyRules | null = null;

  static of(): CustomPolicyRules {
    return (CustomPolicyRules.instance ??= new CustomPolicyRules());
  }

  /**
   * 用户是否自己写了守卫。
   *
   * `minimal` 是引擎自带的内置判定，`generic` 是调度层的容器键，两者均不含用户声明的
   * 领域判据。界面据此决定是否展开边界细节：内置判定红线是通用条款，逐条列出只是噪声。
   */
  hasCustomPolicy(name: unknown): boolean {
    const n = String(name ?? "").trim();
    return Boolean(n) && n !== DEFAULT_POLICY_NAME && n !== CONTAINER_POLICY_NAME;
  }
}
