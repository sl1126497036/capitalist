// 监工自身少量仍需宿主具体值的点。

// 监工自己调模型时，未指定宿主的默认值。
const DEFAULT_SUPERVISOR_CHAT_HOST = "codebuddy";

/**
 * 历史验收报告目录。
 *
 * 早期只在一个宿主上运行，路径直接用了宿主的配置目录名；记录里的旧派单仍指向这里，
 * 换名字会让已完成派单的证据无法对应，所以保留原值，只集中到 impl 层。
 */
const LEGACY_ACCEPTANCE_DIR = ".workbuddy";

export {DEFAULT_SUPERVISOR_CHAT_HOST, LEGACY_ACCEPTANCE_DIR};
