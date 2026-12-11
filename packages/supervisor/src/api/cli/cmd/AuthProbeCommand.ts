/**
 * `auth-probe`：诊断命令。读取要在一次工具调用内完成，询问才会挂到同一次调用上，
 * 所以单独成命令，不受后台常驻进程启动时序影响。
 */

import {OutputUtils} from "../../../kernel/util/OutputUtils";

export class AuthProbeCommand {
  private static instance: AuthProbeCommand | null = null;

  static of(): AuthProbeCommand {
    return (AuthProbeCommand.instance ??= new AuthProbeCommand());
  }

  // 只读一次宿主凭证并输出判定来源；不启动监工，也不输出令牌内容。
  async cmdAuthProbe(): Promise<number> {
    const tok = await import("../../../service/channel/OfficialTokenService");
    const source = tok.OfficialTokenService.of().warmHostToken();
    OutputUtils.write(`${JSON.stringify({source, ...tok.OfficialTokenService.of().hostTokenDiag()}, null, 2)}\n`);
    return source === "none" ? 1 : 0;
  }
}
