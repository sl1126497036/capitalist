// 任务显示顺序：左栏任务队列与任务树看板按同一套分档排列——进行中、排队中（含等待前置、待裁决与待验收）、
// 异常、暂停中、已取消、已完成；同档按任务号从小到大，号相同或无号时按 id 正序收敛，轮询之间保持稳定。
// 本规则只管显示；调度取单顺序见 `DispatchTreeRules.compareQueueOrder`，两者不应互相套用。

/** 排序所需的三个键：分档、任务号、收敛 id。 */
export interface TaskOrderKey {
  /** 分档序号，越小越靠前。 */
  tier: number;
  /** 任务号（裸编号 `02`、`02-2`）；取不到时置为空串，与同档无号的任务一同排在后面。 */
  no: string;
  /** 收敛键：左栏用会话 id，树上用节点 id。 */
  id: string;
}

// 分档序号：调整顺序只需修改这张表，左栏的 `web/src/lib/queueOrder.js` 保持同一顺序。
// 4 与 6 之间空出 5 留给未登记档，档与档之间不共享序号。
const TIER = Object.freeze({run: 0, queue: 1, bad: 2, paused: 3, canceled: 4, done: 6});

// 未登记的分档（服务端新增状态、旧数据）排在已取消之后、已完成之前，不插入已知档之间。
const TIER_UNKNOWN = 5;

// 树节点展示态到分档的映射：待验收与左栏的待裁决同样算作排队，不单独占用一档。
const NODE_TIER: Readonly<Record<string, number>> = Object.freeze({
  running: TIER.run,
  queued: TIER.queue,
  waiting: TIER.queue,
  review: TIER.queue,
  failed: TIER.bad,
  canceled: TIER.canceled,
  done: TIER.done,
});

export class TaskOrderRules {
  private static instance: TaskOrderRules | null = null;

  static of(): TaskOrderRules {
    return (TaskOrderRules.instance ??= new TaskOrderRules());
  }

  /** 左栏会话的分档：服务端 `/api/threads` 的 `bucket` 直接给出分档，前端不根据状态推导。 */
  tierOfBucket(bucket: string): number {
    const key = String(bucket ?? "");
    // 待裁决与排队同档：两者都在等下一步，只是等的对象不同（监工结论 / 启动名额）。
    if (key === "review") return TIER.queue;
    return (TIER as Record<string, number>)[key] ?? TIER_UNKNOWN;
  }

  /**
   * 任务树节点的分档：节点只有展示态；`paused` 是同一行上的暂停标记，含义与左栏“暂停中”相同，
   * 且优先于展示态——暂停会冻结正在运行的派单，按展示态排序会显示为进行中。
   */
  tierOfNode(state: string, paused = false): number {
    if (paused) return TIER.paused;
    return NODE_TIER[String(state ?? "")] ?? TIER.done;
  }

  /** 任务号的比较值：裸编号只取第一段的数字（`02-2` 与 `02` 同为 2）。读不出号时按最大序号处理，排在同档末尾。 */
  taskNoValue(no: string): number {
    const m = /^(\d+)/.exec(String(no ?? "").trim().replace(/^#/, ""));
    return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
  }

  /** 任务显示顺序的比较器：先分档，同档任务号较小者在前，号相同按 id 正序收敛。 */
  compare(a: TaskOrderKey, b: TaskOrderKey): number {
    if (a.tier !== b.tier) return a.tier - b.tier;
    const na = this.taskNoValue(a.no);
    const nb = this.taskNoValue(b.no);
    if (na !== nb) return na - nb;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  }
}
