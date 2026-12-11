// 调度编排的进程内节流表。生命周期与 TickRuntime 一致：一个监工进程一份，跨轮保留。
// 置于 rt 而非类的静态字段，以便从类型上明确“谁持有这张表”，单测也能各自构造一份。
export class SchedulingThrottle {
  // 通道不可用提示的节流窗口。任务根 -> 上次提示时刻。
  readonly channelNoticeAt = new Map<string, number>();

  // 同一个派单“因锁延后”事件的记录间隔。
  readonly lockDeferAt = new Map<string, { first: number; last: number }>();
}
