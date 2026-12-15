/**
 * 监工消息术语表：服务端与看板前端共用本文件的常量，不在别处另写一份。
 *
 * 未知事件、指令、状态回退到“其他事件”/“其他指令”/“未知状态”，不回退到英文枚举。
 */

// 监工发给工作进程的发言会在气泡正文前添加此前缀。收件人已由气泡位置和动作标签表达，前缀只用于
// 将正文改为转述语气；看板展示和追加记录匹配前都需要先移除该前缀。
export const RELAY_PREFIX = "已转告工作进程：";


// 事件名 -> 标签；分类标签与消息正文共用。
export const EVENT_ZH: Readonly<Record<string, string>> = Object.freeze({
  dispatch_open: "派发任务",
  dispatch_done: "任务完成",
  dispatch_failed: "任务失败",
  dispatch_canceled: "取消任务",
  // 旧记录里的写法，读取时仍须能生成标签。
  dispatch_closed: "取消任务",
  dispatch_wake: "消息唤醒",
  dispatch_orphan: "判定失败重派",
  dispatch_retry: "重派任务",
  // 原派单被重派为新派单：通知落在原派单会话中，标签仅显示“已重派”，接手方编号写入正文。
  dispatch_superseded_by: "已重派",
  dispatch_reaped: "回收进程",
  dispatch_superseded: "任务取消",
  dispatch_forced_finished: "超时结束",
  worker_start: "启动进程",
  worker_stopped: "中断进程",
  worker_gone: "进程退出",
  worker_killed: "中断进程",
  worker_looping_killed: "循环中断",
  worker_heartbeat_rescued: "状态检查恢复",
  worker_reaped: "回收进程",
  worker_launch_failed: "进程启动失败",
  supervisor_done: "任务完成",
  stalled: "进行中超时而强制收尾",
  policy_reload: "守卫重载",
  policy_change: "守卫变更",
  policy_error: "守卫解析失败",
  policy_refused: "守卫被拒",
  board_serve: "看板启动",
  board_reload: "看板重启",
  redispatch_capped: "重派达到上限",
  retry_held: "暂不重派",
  dispatch_failure_diagnosed: "失败原因",
  dispatch_cascade_diagnosed: "级联失败原因",
  model_fallback: "模型回退",
  supervisor_cmd: "指令答复",
  supervisor_followup: "待你决定",
  supervisor_recover: "补救",
  supervisor_answer: "回答",
  supervisor_chat_ask: "用户指令",
  supervisor_reply: "监工回复",
  // 上下文压缩：重载（source=reload）与数值推断（source=inferred）共用同一标签。
  context_compacted: "已压缩",
  // 任务根的会话记录缺失：判定为新的生命周期，创建新会话。
  chat_session_new: "新建会话",
  // 历史折叠：折叠成功、失败、补扫超限与摘要淘汰。
  history_folded: "历史折叠",
  history_fold_failed: "折叠失败",
  history_backfill_capped: "补扫超限",
  history_evicted: "历史淘汰",
  mq_message: "申报",
  // 工作进程上报完成时另写的记录事件；同正文的申报在屏时该事件被去重，只在申报缺失时单独显示。
  dispatch_reported: "回报",
  mq_triage: "答复",
  // 答复写成插话后目标单已终结，无人领取：投递失败的原因写在正文里。
  directive_dropped: "未送达",
  // 目标单已上报等裁决时，答复不再写插话队列，并入随后的裁决交回工作进程。
  mq_nudge_folded: "答复并入裁决",
  takeover: "人工接管",
  release: "交还监工",
  direct_inject: "插话登记",
  hook_error: "钩子异常",
  tool: "工具调用",
  supervisor_tick: "状态检查",
  tick_window: "状态检查间隔过长",
  tree_rebuilt: "重建派单树",
});


// 未知事件的回退标签，不回退到原始事件名。
export const EVENT_ZH_FALLBACK = "其他事件";


/**
 * 申报类型（`mq_message` 的 `kind`）-> 界面标签。
 *
 * 类型由工作进程按申报模板填写，标签只用于区分申报内容；未知类型原样显示，
 * 不归入某一类，免得新增类型被读成既有类型。
 */
export const MQ_KIND_ZH: Readonly<Record<string, string>> = Object.freeze({
  question: "询问",
  done: "报告申报",
  stuck: "受阻申报",
  risk: "风险申报",
  quality: "质量申报",
  progress: "进度通报",
  authorize: "授权申请",
});


// 调度指令动作 -> 界面上的中文名。
export const CMD_ZH: Readonly<Record<string, string>> = Object.freeze({
  pause: "暂停调度",
  resume: "恢复调度",
  "set-next": "设定下一步",
  dispatch: "已派单",
  diagnose: "诊断",
  fix: "修复",
  reload: "重载守卫",
  concurrency: "调整并行度",
  // retry 与 redo 是同一个动作的新旧名，标签一致，日志里不出现“其他指令”。
  retry: "重派任务",
  redo: "重派任务",
  amend: "追加要求",
  queue: "插队",
  cancel: "作废派单",
  wake: "恢复派单",
  "pause-tasks": "暂停任务",
  rebuild: "重建摘要",
  ask: "提问",
  instruct: "自然语言调度",
  say: "留言",
  direct: "插话",
  takeover: "人工接管",
  release: "交还监工",
  promote: "立即执行",
  close: "结束",
  "stop-worker": "中断进程",
  answer: "回答提问",
  block: "登记阻塞",
  unblock: "解除阻塞",
  "stop-supervisor": "停止监工",
});


// 未知指令的回退名。
export const CMD_ZH_FALLBACK = "其他指令";


// 记录状态 -> 中文；消息引用状态时不用原始枚举。
export const STATUS_ZH: Readonly<Record<string, string>> = Object.freeze({
  open: "待执行",
  queued: "排队",
  claimed: "已领取",
  starting: "启动中",
  running: "运行中",
  done: "已完成",
  failed: "失败",
  canceled: "已取消",
  orphan: "已失联",
  missing: "缺失",
  gone: "已退出",
  exited: "已退出",
  finished: "已完成",
  paused: "暂停中",
  held: "接管中",
});


// 未知状态的回退词。
export const STATUS_ZH_FALLBACK = "未知状态";


// 守卫被拒的原因 -> 中文。
export const POLICY_KIND_ZH: Readonly<Record<string, string>> = Object.freeze({
  requirement_violation: "需求被删除或降低标准",
});


// 语言无关的技术词：只在正文里出现时统一替换，不改变字段与标识符本身。
export const WORD_ZH: Readonly<Record<string, string>> = Object.freeze({
  worker: "进程",
  spawn: "拉起",
  exit: "退出",
  pid: "进程号",
  hook: "钩子",
  SIGTERM: "终止信号",
});

export class TermsService {
  private static instance: TermsService | null = null;

  static of(): TermsService {
    return (TermsService.instance ??= new TermsService());
  }

  // 事件名 -> 中文标签；未知回退到“其他事件”。
  zhEvent(name: unknown): string {
    const key = String(name ?? "");
    return EVENT_ZH[key] ?? EVENT_ZH_FALLBACK;
  }

  // 指令动作 -> 中文名；未知回退到“其他指令”。
  zhCommand(action: unknown): string {
    const key = String(action ?? "");
    return CMD_ZH[key] ?? CMD_ZH_FALLBACK;
  }

  // dispatch 带 `urgent` 时显示“插队派单”，其余显示“已派单”；只认调用方传入的标记，不做推断。
  zhCommandLabel(action: unknown, urgent?: unknown): string {
    if (String(action ?? "") === "dispatch") return urgent === true ? "插队派单" : "已派单";
    return TermsService.of().zhCommand(action);
  }

  // 记录状态 -> 中文；空值回空串，未知值回退到“未知状态”。
  zhStatus(status: unknown): string {
    const key = String(status ?? "");
    if (!key) return "";
    return STATUS_ZH[key] ?? STATUS_ZH_FALLBACK;
  }

  // 守卫拒绝原因 -> 中文；未知原因原样保留。
  zhPolicyKind(kind: unknown): string {
    const key = String(kind ?? "");
    if (!key) return "";
    return POLICY_KIND_ZH[key] ?? key;
  }
}
