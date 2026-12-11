/**
 * 派单状态规则的唯一来源：只回答“状态属于哪一类”，不回答“派单能否执行”。
 * 后者要看前置与组，属于 `DependencyRules`——分开实现，结构判定就不会再混入状态判定。
 */

/**
 * 派单状态的取值。跨文件唯一来源，类型由此派生。
 *
 * 三处各判一套时（重建、森林视图、未完工集合）终会漏改某个状态，并出现两套并存的规则，因此集中在此处。
 */
export const DISPATCH_STATUS = Object.freeze({
  open: "open",
  claimed: "claimed",
  reported: "reported",
  review: "review",
  done: "done",
  failed: "failed",
  // 取消：关闭、作废、撤回均是同一件事——派单不再执行。发起人记在 `by` 上，
  // 用户取消优先级最高，监工不得自动重派；监工取消（重组、清空、重建）可随流程重新启动。
  canceled: "canceled",
} as const);


export type DispatchStatus = (typeof DISPATCH_STATUS)[keyof typeof DISPATCH_STATUS];


// 派单状态的取值范围。与 `DispatchStatus` 同源，此处以字符串声明，供不引入类型的调用方使用。
export type DispatchStatusLike = string;


// 任务的合并状态。
export const ATTEMPT_STATE = Object.freeze({
  done: "done",
  canceled: "canceled",
  dead: "dead",
  pending: "pending",
} as const);


export type AttemptState = (typeof ATTEMPT_STATE)[keyof typeof ATTEMPT_STATE];


// 操作人：当前状态由谁推进。监工自动重派、重组、清空、重建均算监工；用户点击按钮、
// 发指令、撤回算用户。用户取消优先级最高，监工不得自动重派，除非用户明确要求。
export const ACTOR = Object.freeze({
  user: "user",
  supervisor: "supervisor",
} as const);


export type Actor = (typeof ACTOR)[keyof typeof ACTOR];


// 判定任务状态所需的字段。
type Attempt = { status?: unknown; retry_verdict?: unknown; cascade_at?: unknown };

export class DispatchStatusModel {
  private static instance: DispatchStatusModel | null = null;

  static of(): DispatchStatusModel {
    return (DispatchStatusModel.instance ??= new DispatchStatusModel());
  }

  /** 旧记录的取消写法归一：`closed` / `superseded` 视为 `canceled`，其余原样返回。 */
  canonical(status: DispatchStatusLike): string {
    const s = String(status ?? "");
    return this.isLegacyCanceled(s) ? DISPATCH_STATUS.canceled : s;
  }

  // 旧记录的取消写法：关闭与取代在记录里与取消同义，只在读入层识别，不再保留成状态。
  private isLegacyCanceled(s: string): boolean {
    return s === "closed" || s === "superseded";
  }

  /**
   * 已收尾：任务不再产生新的产出。
   *
   * `done` 表示完成，`canceled` 表示取消。两者对下游的语义相同：不再等待派单。
   */
  isSettled(status: DispatchStatusLike): boolean {
    const s = DispatchStatusModel.of().canonical(status);
    return s === DISPATCH_STATUS.done || s === DISPATCH_STATUS.canceled;
  }

  // 失败。与 `canceled` 分开：失败可以重试，取消不会自行恢复。
  isFailed(status: DispatchStatusLike): boolean {
    return String(status ?? "") === DISPATCH_STATUS.failed;
  }

  // 进行中：已经有人认领，或已经上报、正在等待裁决。
  isInFlight(status: DispatchStatusLike): boolean {
    const s = String(status ?? "");
    return s === DISPATCH_STATUS.claimed || s === DISPATCH_STATUS.reported || s === DISPATCH_STATUS.review;
  }

  // 可派发：等待启动。
  isRunnable(status: DispatchStatusLike): boolean {
    return String(status ?? "") === DISPATCH_STATUS.open;
  }

  // 未到终态：还会变化。终态只有 `done` / `canceled` / `failed`。
  isOpen(status: DispatchStatusLike): boolean {
    return !DispatchStatusModel.of().isSettled(status) && !DispatchStatusModel.of().isFailed(status);
  }

  // 终态：不会再变化。
  isTerminal(status: DispatchStatusLike): boolean {
    return DispatchStatusModel.of().isSettled(status) || DispatchStatusModel.of().isFailed(status);
  }

  /**
   * 判定“记录是平的”时使用的未完工集合。
   *
   * 刻意不含 `reported`：`looksFlat` 只在监工启动时运行一次，改变未完工集合会改变
   * `autoRebuild` 的触发条件，属于行为变更，不属于规则整理。合并到
   * {@link isOpen} 需另行评估，当前保留原样并在此标注。
   */
  isStructureLive(status: DispatchStatusLike): boolean {
    const s = String(status ?? "");
    return s === DISPATCH_STATUS.open || s === DISPATCH_STATUS.claimed || s === DISPATCH_STATUS.review;
  }

  /**
   * 这一行是否表示任务已完成。
   *
   * 带 `rebuilt_at` 的残留由重建关闭，不计入：这类残留并非任务完成。
   * 若不排除，第二次重建会将待办也一并关闭：第一轮将 A 并入 A2（A 记为取消），
   * 第二轮就会将 A 视为“同一任务已完成”，于是 A2 待办也被关闭，最终没有待办剩余。
   */
  isCompletionOf(d: { status?: unknown; rebuilt_at?: unknown }): boolean {
    return DispatchStatusModel.of().isSettled(String(d.status ?? "")) && !String(d.rebuilt_at ?? "");
  }

  /**
   * 任务的最后一次尝试。记录按追加顺序保存，同一任务（同一派生链或接替过来的链）最后写入的记录就是最近一次派单。
   * 重派、重开、监工驳回都只在链尾追加，不改动旧行。因此“任务当前状态”必须看最后一条，不能按“任一派单完成即视为任务完成”判断：
   * 用户重派一个已验收的任务后，旧派单的 `done` 仍代表整条链，新派单仍在运行，下游已继续推进。
   * @param rows 同一任务的全部派单，按记录顺序。
   */
  lastAttemptOf<T extends Attempt>(rows: readonly T[]): T | undefined {
    return rows.length > 0 ? rows[rows.length - 1] : undefined;
  }

  /**
   * 任务的合并状态，以最后一次尝试为准。
   *
   * `dead` 只认“失败且不再重试”：`retry_verdict === "give_up"`，或级联判定将派单判为失败。
   * 可重试的失败不算终态，仍在等待重派。旧派单的状态不再参与判定：重派成功后任务为
   * `done`，重派失败后才回到 `dead`。
   */
  attemptsStateOf(rows: readonly Attempt[]): AttemptState {
    const head = DispatchStatusModel.of().lastAttemptOf(rows);
    if (!head) return ATTEMPT_STATE.pending;
    const status = DispatchStatusModel.of().canonical(String(head.status ?? ""));
    if (status === DISPATCH_STATUS.done) return ATTEMPT_STATE.done;
    if (status === DISPATCH_STATUS.canceled) return ATTEMPT_STATE.canceled;
    if (!DispatchStatusModel.of().isFailed(status)) return ATTEMPT_STATE.pending;
    const verdict = String(head.retry_verdict ?? "");
    const cascaded = Boolean(String(head.cascade_at ?? ""));
    return verdict === "give_up" || cascaded ? ATTEMPT_STATE.dead : ATTEMPT_STATE.pending;
  }
}
