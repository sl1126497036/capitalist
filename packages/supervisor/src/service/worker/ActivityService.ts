/**
 * 状态位与指示气泡的判定来源：工作进程取日志末条语义事件（见 `WorkerLogService` 的 `lastAction`），
 * 监工取正在处理的动作、待执行指令与待答申报，不按时间推断。未命中枚举时由调用方回退到运行中/空闲。
 */

import {JudgeProgressModel, type JudgeProgressItem} from "../../model/record/JudgeProgressModel";
import type {StreamDelta} from "../channel/ChatTypes";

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

/**
 * 调度层实时进度的进程内最新态：root ->（本次判定键 -> 条目）。
 * 落盘由 {@link JudgeProgressModel} 负责，独立看板进程只读盘；写盘按时间节流，避免逐 token 刷文件。
 */
const judgeMemory = new Map<string, Map<string, JudgeProgressItem>>();
const lastJudgeFlush = new Map<string, number>();
// 过程细节落盘的最小间隔：看板视图本身有数秒缓存，不到 1 秒的延迟无感，同时显著减少写盘次数。
const JUDGE_FLUSH_MS = 800;


// `report` 取自派单状态 `reported`，不来自日志事件。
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

  // 仅覆盖常见测试入口。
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

  /** 登记一次判定开始：立即落盘，让看板在模型冷启动阶段就看到“正在分析”。 */
  beginJudge(root: string, init: {key: string; dispatch?: string; lane: string}): void {
    const now = new Date().toISOString();
    const item: JudgeProgressItem = {
      key: init.key,
      lane: init.lane,
      phase: "start",
      label: "正在分析",
      started_at: now,
      updated_at: now,
      ...(init.dispatch ? {dispatch: init.dispatch} : {}),
    };
    ActivityService.of().judgeMapFor(root).set(init.key, item);
    ActivityService.of().flushJudge(root, true);
  }

  /** 消费一条流式增量并更新本次判定的过程摘要；开始登记缺失时直接忽略，不凭空建孤儿条目。 */
  noteJudge(root: string, key: string, delta: StreamDelta): void {
    const map = judgeMemory.get(root);
    const prev = map?.get(key);
    if (!map || !prev) return;
    map.set(key, applyJudgeDelta(prev, delta));
    ActivityService.of().flushJudge(root, false);
  }

  /** 判定结束（成功 / 失败 / 超时 / 中止都走这里）：移除条目并立即落盘，看板随即撤下过程气泡。 */
  endJudge(root: string, key: string): void {
    const map = judgeMemory.get(root);
    if (map) {
      map.delete(key);
      if (map.size === 0) judgeMemory.delete(root);
    }
    lastJudgeFlush.delete(root);
    JudgeProgressModel.of().write(root, map ? [...map.values()] : []);
  }

  /** 当前仍在进行的判定条目（读盘）：独立 board 进程与监工内置看板走同一份数据。 */
  judgeProgressOf(root: string): JudgeProgressItem[] {
    return JudgeProgressModel.of().read(root);
  }

  /** 关联到某张派单的最新判定进度；无关联（全局判定）或已结束时返回 null。 */
  judgeForDispatch(root: string, dispatchId: string): JudgeProgressItem | null {
    const id = String(dispatchId ?? "");
    if (!id) return null;
    const hit = JudgeProgressModel.of()
      .read(root)
      .filter((it) => it.dispatch === id)
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
    return hit ?? null;
  }

  /** 最近更新的一条判定，用于监工全局状态行展示过程细节。 */
  currentJudge(root: string): JudgeProgressItem | null {
    const items = JudgeProgressModel.of().read(root);
    if (items.length === 0) return null;
    return [...items].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0] ?? null;
  }

  private judgeMapFor(root: string): Map<string, JudgeProgressItem> {
    let map = judgeMemory.get(root);
    if (!map) {
      map = new Map();
      judgeMemory.set(root, map);
    }
    return map;
  }

  // 节流落盘：force 用于开始与结束；过程增量按 JUDGE_FLUSH_MS 合并写。
  private flushJudge(root: string, force: boolean): void {
    const now = Date.now();
    if (!force && now - (lastJudgeFlush.get(root) ?? 0) < JUDGE_FLUSH_MS) return;
    lastJudgeFlush.set(root, now);
    JudgeProgressModel.of().write(root, [...(judgeMemory.get(root)?.values() ?? [])]);
  }
}

// 把流式增量压成判定进度条目的纯函数：只保留一行可读摘要，不累积模型协议正文。
export function applyJudgeDelta(prev: JudgeProgressItem, delta: StreamDelta): JudgeProgressItem {
  const now = new Date().toISOString();
  if (delta.kind === "tool") {
    return {
      ...prev,
      phase: "tool",
      label: judgeToolLabel(delta.name),
      // 工具开始事件不带 detail，置空避免残留上一个工具的命令；入参解析完成后会再带 detail 覆盖。
      detail: delta.detail ? oneLine(delta.detail, 140) : "",
      updated_at: now,
    };
  }
  if (delta.kind === "thinking") {
    // 思考分片只在同一思考阶段内接续；上一阶段若是工具调用，其命令摘要不能串到思考文案前。
    const base = prev.phase === "thinking" && prev.detail ? `${prev.detail} ` : "";
    // 只保留拼接后的尾部，避免长思考把整段历史带进状态文件。
    const detail = tailClip(`${base}${delta.text}`, 140);
    return {...prev, phase: "thinking", label: "正在思考", detail, updated_at: now};
  }
  // text 为 DO/TITLE/WHY 协议正文，直接展示会闪烁动作行；清空工具细节，只表明正在形成结论。
  return {...prev, phase: "text", label: "正在形成判定结论", detail: "", updated_at: now};
}

const JUDGE_TOOL_LABELS: ReadonlyArray<[RegExp, string]> = [
  [/bash|shell|command|exec|terminal|powershell|cmd/i, "正在执行核查命令"],
  [/grep|glob|search|find|\brg\b/i, "正在检索代码与记录"],
  [/read|view|cat|open/i, "正在读取相关文件"],
  [/write|create|edit|modify|patch/i, "正在核对改动内容"],
  [/fetch|web|http|url/i, "正在查阅在线资料"],
  [/task|agent/i, "正在分派核查子任务"],
];

function judgeToolLabel(name: string): string {
  const n = String(name ?? "");
  for (const [re, label] of JUDGE_TOOL_LABELS) if (re.test(n)) return label;
  return `正在使用工具 ${oneLine(n, 24)}`;
}

function oneLine(value: unknown, max: number): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function tailClip(value: string, max: number): string {
  const flat = String(value ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(flat.length - max) : flat;
}
