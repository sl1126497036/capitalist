/**
 * 状态位与指示气泡的判定来源：工作进程取日志末条语义事件（见 `WorkerLogService` 的 `lastAction`），
 * 监工取正在处理的动作、待执行指令与待答申报，不按时间推断。未命中枚举时由调用方回退到运行中/空闲。
 */

/**
 * 工作进程当前动作。`report` 取自派单状态 `reported`，不来自日志事件。
 */

// 本模块的可变状态。模块外不可见。
const state = {
  /**
   * 正在进行的动作按类型计数，计数归零时视为结束。只在动作发起的进程内有效：
   * `/api/capitalist-chat` 标 `chat`，收尾复核标 `review`，写总结标 `summary`。
   * 分诊与派单不在此登记：两者的状态记录在派单行与指令队列上，由 `supervisorActivityOf` 读取记录推断。
   * 独立启动的 `capitalist board` 与监工并非同一进程，读不到这里的登记；收尾阶段的状态只在内置看板显示。
   */
  inflight: new Map<SupervisorActivity, number>(),
};


export type WorkerDoing = "report" | "test" | "build" | "command" | "reply" | "waiting";


// 包管理器脚本：`npm test` / `pnpm run test` / `yarn test` / `bun test`。
const PKG_TEST = String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b`;

// JS 测试框架的独立入口：`vitest` / `jest` / `mocha`。
const JS_TESTER = String.raw`\b(?:vitest|jest|mocha)\b`;

// 其他语言与运行时的测试入口：`pytest` / `go test` / `cargo test` / `node --test` / `playwright test`。
const OTHER_TESTER = String.raw`\bpytest\b|\bgo\s+test\b|\bcargo\s+test\b|\bnode\s+--test\b|\bplaywright\s+test\b`;

const TEST_COMMAND = new RegExp(`(?:${PKG_TEST})|(?:${JS_TESTER})|(?:${OTHER_TESTER})`, "i");


// 包管理器构建脚本：`npm run build` 等。注意 `run` 是必需的，`npm build` 不算。
const PKG_BUILD = String.raw`\b(?:npm|pnpm|yarn|bun)\s+run\s+build\b`;

// 构建器与编译器的独立入口。
const BUILDER = String.raw`\bvite\s+build\b|\btsc\b|\bwebpack\b|\brollup\b`;

// 其他语言与构建系统的入口。
const OTHER_BUILD = String.raw`\bcargo\s+build\b|\bgo\s+build\b|\bmake\b|\bmsbuild\b|\bdotnet\s+build\b`;

const BUILD_COMMAND = new RegExp(`(?:${PKG_BUILD})|(?:${BUILDER})|(?:${OTHER_BUILD})`, "i");


/**
 * 监工动作类型。
 *
 * - `triage`   处理工作进程的申报与答复
 * - `review`   队列清空后复核整批任务是否达成用户的要求
 * - `summary`  复核通过后写结束总结
 * - `dispatch` 调度与派单
 * - `chat`     监工对话
 * - `reload`   上下文重载
 */
export type SupervisorActivity = "triage" | "review" | "summary" | "dispatch" | "chat" | "reload";


/**
 * 指示气泡状态：每个动作对应一种状态，界面按状态选取文案。`scheduling` 是待执行指令里不含派单动作时的状态；
 * `idle` 表示监工在线但当前无正在执行的动作，界面只在仍有未完成任务时显示空闲词（“监管中”）。
 */
export type SupervisorActivityKind =
  | "analyze"
  | "dispatch"
  | "scheduling"
  | "reply"
  | "review"
  | "summary"
  | "compacting"
  | "idle";

export const CAPITALIST_ACTIVITY_OF: Record<SupervisorActivity, SupervisorActivityKind> = {
  triage: "analyze",
  review: "review",
  summary: "summary",
  dispatch: "dispatch",
  chat: "reply",
  reload: "compacting",
};


/** 当前正在进行的动作；多个动作同时进行时取第一个登记的类型（稳定顺序见 {@link CAPITALIST_ACTION_ORDER}）。 */
const CAPITALIST_ACTION_ORDER: SupervisorActivity[] = ["summary", "review", "triage", "dispatch", "chat"];


/**
 * 会新建派单的指令动作。direct 队列里出现这些动作时按“派单”显示，
 * 其余动作（暂停、唤醒、插话等）只是调度动作，按“调度”显示。
 */
const DISPATCH_ACTIONS: readonly string[] = [
  "dispatch",
  "amend",
  "fix",
  "diagnose",
  "retry",
  "redo",
  "promote",
  "queue",
  "rebuild",
];

export class ActivityService {
  private static instance: ActivityService | null = null;

  static of(): ActivityService {
    return (ActivityService.instance ??= new ActivityService());
  }

  // 仅识别常见测试与构建入口；无法识别时归入 `command`，不推断更具体的动作。
  isTestCommand(command: string): boolean {
    const c = String(command || "");
    return TEST_COMMAND.test(c);
  }

  isBuildCommand(command: string): boolean {
    const c = String(command || "");
    return BUILD_COMMAND.test(c);
  }

  // 日志动作 -> 界面动作；`null` / `undefined` 表示无法判定，由调用方回退。
  doingOfAction(action: { phase?: string; command?: string } | null | undefined): WorkerDoing | "" {
    if (!action) return "";
    if (action.phase === "reply") return "reply";
    if (action.phase === "waiting") return "waiting";
    if (action.phase === "command") {
      const cmd = String(action.command || "");
      if (ActivityService.of().isTestCommand(cmd)) return "test";
      if (ActivityService.of().isBuildCommand(cmd)) return "build";
      return "command";
    }
    return "";
  }

  enterSupervisorAction(action: SupervisorActivity): () => void {
    state.inflight.set(action, (state.inflight.get(action) ?? 0) + 1);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const n = (state.inflight.get(action) ?? 1) - 1;
      if (n > 0) state.inflight.set(action, n);
      else state.inflight.delete(action);
    };
  }

  currentSupervisorAction(): SupervisorActivity | "" {
    for (const a of CAPITALIST_ACTION_ORDER) if ((state.inflight.get(a) ?? 0) > 0) return a;
    return "";
  }

  /**
   * 待执行指令对应的活动：队列里还有未消费的指令，说明监工正在执行决定对应的动作。
   * 有派单动作时按派单显示，否则按调度显示；队列为空时返回空串，交给后续事实兜底。
   */
  private pendingDirectiveActivityOf(actions: readonly string[] | undefined): SupervisorActivityKind | "" {
    if (!actions || actions.length === 0) return "";
    return actions.some((a) => DISPATCH_ACTIONS.includes(String(a ?? ""))) ? "dispatch" : "scheduling";
  }

  /**
   * 监工指示状态。判定优先级：重载 -> 运行中动作 -> 待执行指令 -> 待处理申报 -> 空闲。
   * 重载标记、待执行指令与待答申报均取自磁盘记录，独立启动的 `capitalist board` 同样可判定。
   */
  supervisorActivityOf(args: {
    action?: SupervisorActivity | "";
    pendingDirectives?: readonly string[] | undefined;
    hasPendingReceipt?: boolean;
    reloading?: boolean;
  }): { kind: SupervisorActivityKind; action: SupervisorActivity | "" } {
    if (args.reloading) return {kind: "compacting", action: "reload"};
    const act = args.action ?? "";
    if (act) return {kind: CAPITALIST_ACTIVITY_OF[act], action: act};
    // 指令阶段先于分诊执行：队列里还有指令时，监工当前处理派单，而非判定申报。
    const pending = this.pendingDirectiveActivityOf(args.pendingDirectives);
    if (pending) return {kind: pending, action: pending === "dispatch" ? "dispatch" : ""};
    if (args.hasPendingReceipt) return {kind: "analyze", action: "triage"};
    // 只剩工作进程在运行：监工此刻无具体动作，界面按未完成任务显示空闲词。
    return {kind: "idle", action: ""};
  }
}
