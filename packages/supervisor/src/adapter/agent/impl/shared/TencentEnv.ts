/** 腾讯系宿主（CodeBuddy / WorkBuddy）共用的环境变量剔除表：宿主注入的会话与工具调用标识会让 CLI
 *  按“会话内的一次调用”运行，表现为不产出会话内容、被心跳超时判定失败。
 *  独占项留在各自 impl：codebuddy 另剔 `CODEBUDDY_HOST`，workbuddy 另剔 `WORKBUDDY_SESSION_ID`。 */
const TENCENT_SESSION_ENV_DROP_NAMES: readonly string[] = [
  "CODEBUDDY_SESSION_ID",
  "CODEBUDDY_CONVERSATION_MESSAGE_ID",
  "CODEBUDDY_CONVERSATION_REQUEST_ID",
  "CODEBUDDY_TOOL_CALL_ID",
  "CODEBUDDY_MCP_CONFIG",
  "CODEBUDDY_DOCUMENT_IPC_ADDRESS",
];

export {TENCENT_SESSION_ENV_DROP_NAMES};
