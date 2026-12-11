/** POSIX 退出码决策：2 阻断、stderr 回填模型，不依赖结构化 JSON。
 *  没有注入通道时，采用 POSIX 退出码方案的 impl 必须声明 `injects: false`（stderr 只在终端可见）。 */

import type {HookDecision} from "../../ContractGateway";


// 阻断用的退出码。
export const POSIX_BLOCK_CODE = 2;

export class PosixExitGateway {
  private static instance: PosixExitGateway | null = null;

  static of(): PosixExitGateway {
    return (PosixExitGateway.instance ??= new PosixExitGateway());
  }

  /**
   * 拒绝：写 stderr，返回退出码 2。
   *
   * stderr 写入失败不影响返回码。
   */
  posixDeny(reason: string): HookDecision {
    process.stderr.write(`${reason}\n`);
    return {code: POSIX_BLOCK_CODE};
  }

  /**
   * 无注入通道时的退化实现：写 stderr，不阻断。
   *
   * stderr 写入失败不影响返回码。
   */
  posixInject(context: string): HookDecision {
    process.stderr.write(`${context}\n`);
    return {code: 0};
  }
}
