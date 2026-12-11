/** 启动时的登录态诊断：只在令牌下发开启时读一次宿主登录态，由本进程发起、不接收外部令牌。
 *  令牌只写入本进程环境（监工、对话通道、工作进程共用），不进 argv、不写文件与日志。
 *  结论写 `.capitalist/auth-diag.json`（只含判定与错误码），读取失败的提示只走 stdout。 */

import {config as configLoc} from "../../../model/record/PathLayoutModel";
import {JsonFileUtils} from "../../../kernel/util/JsonFileUtils";
import {Lang} from "../../../kernel/Lang";
import {OutputUtils} from "../../../kernel/util/OutputUtils";

export class AuthDiagCommand {
  private static instance: AuthDiagCommand | null = null;

  static of(): AuthDiagCommand {
    return (AuthDiagCommand.instance ??= new AuthDiagCommand());
  }

  /**
   * @param verbose 打印“未下发令牌”等正常结论。默认只在读取出错时输出；启动横幅只保留
   * 看板地址与运行状态，正常启动时无需输出这行提示。
   */
  async runAuthDiag(root: string, verbose = false): Promise<void> {
    const tok = await import("../../../service/channel/OfficialTokenService");
    const diagFile = configLoc.authDiag(root);
    const saveDiag = (value: unknown): void => {
      try {
        JsonFileUtils.of().writeJson(diagFile, value);
      } catch {
        // 诊断写失败不影响启动
      }
    };

    if (!tok.OfficialTokenService.of().tokenInjectionEnabled()) {
      if (!verbose) {
        saveDiag({injection: "off"});
        return;
      }
      OutputUtils.write(
        Lang.of().t(
          "[supervisor] no host token injected; workers and the chat channel use the host CLI login.\n",
          "[监工] 未下发宿主令牌：工作进程与对话通道使用宿主自身的登录态。\n",
        ),
      );
      saveDiag({injection: "off"});
      return;
    }

    if (!tok.OfficialTokenService.of().tokenInjectorPresent()) {
      OutputUtils.write(
        Lang.of().t(
          "[supervisor] no host token injected: injector not found.\n",
          "[监工] 未下发宿主令牌：注入组件不存在。\n",
        ),
      );
      saveDiag(tok.OfficialTokenService.of().hostTokenDiag());
      return;
    }

    const source = tok.OfficialTokenService.of().warmHostToken();
    saveDiag(tok.OfficialTokenService.of().hostTokenDiag());

    if (source !== "none") {
      OutputUtils.write(
        Lang.of().t(
          "[supervisor] host token acquired; chat and dispatch use it without further prompts.\n",
          "[监工] 已取得宿主令牌：对话与派单直接使用，无需再次询问。\n",
        ),
      );
      return;
    }

    const failure = tok.OfficialTokenService.of().officialTokenFailure();
    const code = String(tok.OfficialTokenService.of().hostTokenDiag()["errorCode"] ?? "");
    const en =
      failure === "missing"
        ? "[supervisor] host token unavailable: login state not visible. If the host is signed in, the sandbox reports it as missing; see .capitalist/auth-diag.json.\n"
        : failure === "encrypted"
          ? "[supervisor] host token unavailable: login state is encrypted and cannot be read.\n"
          : `[supervisor] host token unavailable: authorization denied or timed out${code ? ` (${code})` : ""}. Restart the supervisor and choose "always allow for this session" in the prompt.\n`;
    const zh =
      failure === "missing"
        ? "[监工] 未取得宿主令牌：宿主登录态不可见。若宿主已登录，说明沙箱导致文件存在性判定误报，详见 .capitalist/auth-diag.json。\n"
        : failure === "encrypted"
          ? "[监工] 未取得宿主令牌：宿主登录态为加密格式，无法取出访问令牌。\n"
          : `[监工] 未取得宿主令牌：授权请求被拒或未响应${code ? `（${code}）` : ""}，重启监工并在弹窗中选择“本次会话内始终允许”。\n`;
    OutputUtils.write(Lang.of().t(en, zh));
  }
}
