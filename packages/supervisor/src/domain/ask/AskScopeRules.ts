// 问题归属：一条裁决问题归属哪张派单或哪个分片，或两者均无归属。

// 归属只按问题所挂对象判定，不看提问方：派单或分片上的问题随对应派单流转，答复送回原派单恢复执行，
// 并列入工作进程简报；两者均无归属的问题没有可交回的派单，仅在监工面板答复与跟踪，不进简报。
export interface AskScope {
  // 所属派单。
  dispatch?: string;
  // 所属分片。全局问题（整个任务根）留空。
  shard?: string;
  // 受理方；默认交由用户处理。
  to?: string;
}

export class AskScopeRules {
  private static instance: AskScopeRules | null = null;

  static of(): AskScopeRules {
    return (AskScopeRules.instance ??= new AskScopeRules());
  }

  // 独立问题：既无派单也无分片。
  // 判据只在本函数计算，不设 `standalone` 字段，也不在多处重算：
  // 否则前端会漏判分片，同一问题在不同位置得到不同判定。
  isStandalone(ask: AskScope): boolean {
    return !ask.dispatch && !ask.shard;
  }

  /**
   * 是否该由用户回答：直接问用户的问题，或等监工受理而监工不在线的问题。
   *
   * 监工在线时，工作进程的提问先在监工处处理，处理不了才转用户；不将这层等待显示成
   * 用户的待答问题，否则工作进程一提问就打断用户，转交与否也就无区别。
   */
  asksUser(ask: AskScope, supervisorAlive: boolean): boolean {
    if (ask.to !== "supervisor") return true;
    return !supervisorAlive;
  }
}
