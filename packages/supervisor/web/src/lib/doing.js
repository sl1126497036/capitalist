// 状态位 / 指示气泡文案表，动作与后端 activity.ts 枚举对应。
import {t} from "./i18n.js";

// 工作进程动作 -> 状态词。report 覆盖申报与汇报两个环节。
export const WORKER_DOING_TEXT = {
  report: "汇报执行结果",
  test: "运行测试",
  build: "构建",
  command: "执行命令",
  reply: "正在生成回复",
  waiting: "等待外部结果",
};

// 任务卡与工作进程指示气泡共用的回落词。
export const WORKER_DOING_FALLBACK = "运行中";

// 监工动作 -> 状态词。一个动作一个状态词，界面据此出词，与工作进程那张表分开维护：
// 监工没有工具调用与执行阶段，两张表只在“回复”这一层含义上重合，词仍各写各的。
export const CAPITALIST_ACTIVITY_TEXT = {
  analyze: "正在分析",
  dispatch: "正在派单",
  scheduling: "正在调度",
  reply: "正在回复",
  // 收尾先复核整批是否达成要求，再写总结；两档均发生在队列清空之后。
  review: "正在复核",
  summary: "写总结",
  // 上下文重载期间（服务端 activity.action=reload）使用该状态。
  compacting: "压缩中",
  // 监工在线但没有具体动作：有未完成任务时界面才显示这个词。
  idle: "监管中",
};

// 未知动作按“监管中”处理：监工在线却说不出在做什么时，这是唯一不误导的说法。
export const CAPITALIST_ACTIVITY_FALLBACK = "监管中";

export function workerDoingText(doing) {
  const v = WORKER_DOING_TEXT[String(doing || "")];
  return t(v || WORKER_DOING_FALLBACK);
}

export function supervisorActivityText(activity) {
  const kind = String(activity?.kind || "");
  return t(CAPITALIST_ACTIVITY_TEXT[kind] || CAPITALIST_ACTIVITY_FALLBACK);
}
