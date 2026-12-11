// 阶段表的可变状态：跨调度轮次保留，进程内仅一份。启动时创建一次，交给 TickRuntime 持有。

import type {Policy} from "../../model/policy/PolicyModel";

/** 跨轮可变字段的初值集合，字段语义见各字段上的注释。 */
export interface RuntimeMutableState {
  hot: { file: string; mtimeMs: number; hash: string; policy: Policy } | null;
  lastPolicyError: string | null;
  recentChangeTicks: number[];
  concurrencyOverride: number | null;
  boardDownTicks: number;
  lastHookHeal: number;
  stall: { sig: string; ticks: number; reported: boolean };
}

export class RuntimeMutable {
  static create(): RuntimeMutableState {
    // 热加载状态：跨调度轮次保留上一份守卫，用于判断变化及在解析失败时回落。
    const hot = null;
    // 同一段守卫错误只报一次：若随调度轮次重读，会每几秒报告一次，会让记录与看板迅速膨胀。
    const lastPolicyError = null;
    // 最近几个调度轮次的变更计数，用于“守卫本身不稳定”提示。
    const recentChangeTicks: number[] = [];
    // 面板调度指令 `concurrency` 的运行时覆盖值仅在本次进程内有效，重启后恢复为 --workers，不作为长期配置。
    const concurrencyOverride = null;
    // 连续几轮检测不到看板监听。看板重启期间 listening 会短暂为 false，需连续 3 轮才判定为下线。
    const boardDownTicks = 0;
    // hook 自检的上次时间戳，用于节流。声明在循环外，跨调度轮次保留。
    const lastHookHeal = 0;
    // 停滞检测状态，跨调度轮次保留。
    const stall = {sig: "", ticks: 0, reported: false};
    return {hot, lastPolicyError, recentChangeTicks, concurrencyOverride, boardDownTicks, lastHookHeal, stall};
  }
}
