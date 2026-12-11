/** 宿主会话标识判定：执行单条命令时宿主注入会话与工具调用标识，终端直接执行时没有。
 *  区分规则是：会话内不起常驻进程，终端内允许常驻。 */

// 会话与工具调用标识变量。名单来自宿主注入，不随版本变化。
export const SESSION_ENV_NAMES: readonly string[] = [
  "CODEBUDDY_SESSION_ID",
  "CODEBUDDY_CONVERSATION_MESSAGE_ID",
  "CODEBUDDY_CONVERSATION_REQUEST_ID",
  "CODEBUDDY_TOOL_CALL_ID",
  "CODEBUDDY_MCP_CONFIG",
  "CODEBUDDY_DOCUMENT_IPC_ADDRESS",
  "CLAUDE_SESSION_ID",
];

export class SessionEnvGateway {
  private static instance: SessionEnvGateway | null = null;

  static of(): SessionEnvGateway {
    return (SessionEnvGateway.instance ??= new SessionEnvGateway());
  }

  // 当前进程是否由宿主会话派生。
  inHostSession(): boolean {
    return SESSION_ENV_NAMES.some((name) => Boolean(process.env[name]));
  }

  /**
   * WorkBuddy 的会话运行在沙箱内：常驻进程随命令结束，无法支撑监工。
   *
   * 判定同时要求“由宿主会话派生”与“宿主是 WorkBuddy”：桌面进程拉起的终端也会继承
   * `WORKBUDDY_*`，只看产品变量会将普通终端误判成会话。
   */
  inSandboxedHostSession(): boolean {
    return this.inHostSession() && this.isWorkbuddyHost();
  }

  // 当前宿主是否为 WorkBuddy。变量名取产品标识，不依赖版本。
  isWorkbuddyHost(): boolean {
    return Boolean(
      process.env.WORKBUDDY_PRODUCT_NAME ||
      process.env.WORKBUDDY_IS_PACKAGED ||
      process.env.WORKBUDDY_APP_NAME,
    );
  }
}
