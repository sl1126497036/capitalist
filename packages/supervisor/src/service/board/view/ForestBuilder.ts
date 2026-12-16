/**
 * 森林视图：将派单记录投影成任务树，附分组、断链与失败原因。每次请求重算，递归带访问集合。
 */

import {DispatchTreeRules} from "../../../model/rules/DispatchTreeRules";
import {JsonFileUtils} from "../../../kernel/util/JsonFileUtils";
import {IdFormatUtils} from "../../../kernel/util/IdFormatUtils";
import {board as boardLoc} from "../../../model/record/PathLayoutModel";
import {DispatchReadsModel, Dispatch} from "../../../model/record/DispatchReadsModel";
import {WorkersModel} from "../../../model/record/WorkersModel";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../../model/record/DispatchStatusModel";
import {DispatchActorModel} from "../../../model/record/DispatchActorModel";
import {PrerequisitesRules} from "../../../model/rules/PrerequisitesRules";
import {DependencyRules} from "../../../model/rules/DependencyRules";
import {type GroupIndex, GroupsModel} from "../../../model/record/GroupsModel";
import {IdMapModel} from "../../../model/record/IdMapModel";
import {NodeRefRules} from "../../../model/rules/NodeRefRules";
import {GroupGraphRules, type GroupStatus} from "../../../model/rules/GroupGraphRules";
import {UsageService} from "../../usage/UsageService";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {DispatchTitleRules} from "../../../domain/dispatch/DispatchTitleRules";
import {TaskOrderKey, TaskOrderRules} from "../../../model/rules/TaskOrderRules";
import {TreeShapeRules, type RedispatchOrigin} from "../../../domain/tree/TreeShapeRules";
import {GroupOverlayView, type ForestOverlay, type GroupBadge} from "../../../domain/tree/GroupOverlayView";

export interface ForestTreeStats {
  total: number;
  done: number;
  failed: number;
  running: number;
  queued: number;
  waiting: number;
  review: number;
  canceled: number;
  // 尚未完成的数量：total - done - canceled。
  remaining: number;
  // 断链子树中未完成节点数（含失败节点）。
  blocked: number;
}

export interface ForestTreeView {
  // 树根派单 id；成环树用环上第一个节点。
  rootId: string;
  // 树中存在未完成节点（running / queued / waiting / review）。
  alive: boolean;
  // 成环树：图上按降级样式展示。
  cycle: boolean;
  maxDepth: number;
  stats: ForestTreeStats;
  // 先序扁平列表，父节点排在子节点之前；前端按 `parent` 构建层级。
  nodes: ForestNodeView[];
}

export interface ForestView {
  root: string;
  // 无树（记录为空）。
  empty: boolean;
  trees: ForestTreeView[];
  totals: ForestTreeStats;
  anomalies: {
    // 成环节点组，每组按回边顺序给出。
    cycles: string[][];
    // 父节点不在记录里的节点。
    orphans: string[];
    // 既不在任何树下、也不在环上的节点（正常数据为空）。
    unplaced: string[];
  };
  // 降级说明：脏数据时说明处理方式，正常为空串。
  degraded: string;
  generatedAt: string;
}

// 构建一棵树所需的上下文。参数收进对象：树、组、边三类信息各自成组，避免长参数列表。

interface WalkContext {
  rows: Map<string, Dispatch>;
  children: Record<string, string[]>;
  seqOf: Map<string, number>;
  stateOf: (d: Dispatch) => ForestNodeState;
  stuckOf: (d: Dispatch) => string;
  // 多个散列前置未完成时的剩余总数；单前置、组与屏障返回 0。
  waitCountOf: (d: Dispatch) => number;
  // 屏障规模；非屏障派单返回全零，界面不显示等待说明。
  barrierOf: (d: Dispatch) => { alive: number; running: number; queued: number };
  reasonOf: (d: Dispatch) => string;
  retriesOf: (d: Dispatch) => number;
  cycleSet: Set<string>;
  noOf?: ((id: string) => string) | undefined;
  infoOf?: ((d: Dispatch) => { model: string; started_at: string; ended_at: string }) | undefined;
  // 组节点 id -> 成员统计。出现键即表示该节点是组。
  groupOf: Map<string, GroupBadge>;
  // 节点 id -> 换派单来源；键不存在表示该派单未接替过其他派单。
  redispatchOf: Map<string, RedispatchOrigin>;
  // 子节点 id -> 子节点相对父节点的边类型。
  edgeOf: Map<string, "member" | "after">;
  // 子节点 id -> 展示用父 id。组成员的数据父是组的上游，树上应挂在组下。
  parentViewOf?: Map<string, string> | undefined;
}

/**
 * 从给定的根构建扁平先序列表。`breakAt` 为链上的断链祖先 id，子节点继承；
 * `visited` 防环，`limit` 限制节点数。
 */

/**
 * 将组叠到派单森林上：为组构造一条虚拟行并入 `byId`，再将成员从原父节点移出并挂到组下。
 * 组在树上占一个节点，成员与挂组的派单均为其子节点；组的状态由成员派生，
 * 映射成派单状态后交给同一套 `stateOf`，断链于是沿组向下传递，不需要第二套阻断逻辑。
 */

interface ForestAccessors {
  stateOf: (d: Dispatch) => ForestNodeState;
  stuckOf: (d: Dispatch) => string;
  waitCountOf: (d: Dispatch) => number;
  barrierOf: (d: Dispatch) => { alive: number; running: number; queued: number };
  reasonOf: (d: Dispatch) => string;
  retriesOf: (d: Dispatch) => number;
}

export type ForestNodeState = "running" | "queued" | "waiting" | "review" | "done" | "failed" | "canceled";

// 打开弹窗时一张卡片要的全部字段。

export interface ForestNodeView {
  id: string;
  /**
   * 节点类型。`group` 是分组：组内并行、整组完成才放行挂在组上的派单。
   * 组不是任务，不占任务编号，也不计入节点总数。
   */
  kind: "dispatch" | "group";
  // 组节点专有：已完成成员数。
  groupDone?: number;
  // 组节点专有：成员总数。
  groupTotal?: number;
  // 组节点专有：断链的成员 id；未断链为空。
  groupBroken?: string;
  // 相对父节点的边类型：组成员（`member`）或挂在组后的下游（`after`）。
  edge?: "member" | "after";
  // 任务编号（`01`、`21`…，任务编号表里的号）；表中尚无为空串。
  no: string;
  title: string;
  state: ForestNodeState;
  // 调度暂停时建的派单：状态仍是排队，但补一行“暂停中”，与左栏任务卡同一规则。
  paused: boolean;
  // 记录原始状态，排障时对照用。
  status: string;
  /**
   * 操作人：`user` 或 `supervisor`，只有完成与取消的节点会带。
   *
   * 节点上单独一行显示，让“这件事由谁完成”在树上可见；进行中、排队、异常不带。
   */
  by: string;
  // 派单记录里的模型 id；老记录未含该字段时为空串。
  model: string;
  // 启动时刻（ISO）：取认领时刻，未被认领时取建单时刻；与左栏任务卡的“启动”同义。
  started_at: string;
  // 结束时刻（ISO）：终态的完成或关闭时刻；非终态为空串，由前端计算时长。
  ended_at: string;
  // 重派次数：同一派生链在当前节点之前出现过几次，与 `attempt - 1` 取大。
  retries: number;
  // 换派单重做的来源派单号（被接替那张派单的派生链根，如 `10-1`）；未换过派单时不下发。
  redispatchOf?: string;
  // 来源派单的结束原因摘要；来源已被归档或未写原因时为空串。
  redispatchReason?: string;
  // 失败原因摘要（只对失败节点有值），已截断。
  reason: string;
  // 直接子节点数。
  childCount: number;
  // 相对树根的层数；根为 0。
  depth: number;
  // 父节点 id；根为空串。
  parent: string;
  // 阻塞来源：等前置时为前置 id，断链时为断链祖先 id，否则空串。
  stuckOn: string;
  /**
   * 等待的前置单编号（如 `05`）。
   *
   * `stuckOn` 是记录派单号（`2-2`），界面上写“等待 #2-2”既不是任务编号，也不便阅读；
   * 编号表能查到就填这里，查不到留空串，由前端改为显示 id 本身。
   */
  stuckOnNo: string;
  /**
   * 同一批未完成的散列前置总数（含 `stuckOnNo` 指向的首个）。
   * 仅多个派单前置时下发；单前置、组前置与屏障不下发，界面沿用各自文案。
   */
  stuckWaitCount?: number;
  // 自身失败、处于环上或祖先失败时置真；运行中或待验收的节点不标记。
  blocked: boolean;
  // 断链的祖先 id（含自己失败的情况）；未断链为空串。
  blockedBy: string;
  /**
   * 等 `"*"` 屏障时的规模：还有几个任务未到终态。
   *
   * 屏障不是具体节点，`stuckOn` 里放不下，而屏障又确实挡着派发。
   * 不下发这份计数，界面只能显示“排队中”，易被理解为随时可执行。
   */
  waitBarrier?: { alive: number; running: number; queued: number } | undefined;
  // 处于环上或环的下游，按脏数据展示。
  inCycle: boolean;
  // 记录里的先后序号：前端只在同一层内按它排，保证兄弟顺序与记录一致。
  seq: number;
}

// 派单标题规则与 board/message/snapshot.ts 的 `dispatchTitle` 一致：依次取 title、分片短名、正文摘要，不回退到分片 id。

export class ForestBuilder {
  private static instance: ForestBuilder | null = null;

  /** 进程内单例。服务不持有状态，root 由参数传入，多个任务根共用一份。 */
  static of(): ForestBuilder {
    return (ForestBuilder.instance ??= new ForestBuilder());
  }

  private static readonly LIMITS = Object.freeze({
    maxReason: 120,
  });

  // 展示态。`waiting` = 排队中且前置未满足；`review` = 已上报/待验收。

  private clearedDispatches(root: string): Set<string> {
    const marks = JsonFileUtils.of().readJson<Record<string, { dispatch?: string }>>(boardLoc.cleared(root), {});
    const out = new Set<string>();
    for (const m of Object.values(marks ?? {})) {
      const id = String(m?.dispatch ?? "").trim();
      if (id) out.add(id);
    }
    return out;
  }

  /**
   * 从派单行里摘掉被清除的任务。
   *
   * 同一派生链的尝试一并移除：清除的是“这条任务”，不是某一次重派。被移除节点的子节点改判为根，
   * 否则 `dispatchForest` 会将它们记成孤立前置，树上看不出它们只是父节点被隐藏了。
   */

  private dropCleared(rows: Dispatch[], cleared: Set<string>): Dispatch[] {
    if (cleared.size === 0) return rows;
    const gone = new Set<string>();
    for (const r of rows) if (cleared.has(String(r.id))) gone.add(PrerequisitesRules.of().lineageOf(r));
    if (gone.size === 0) return rows;
    const kept = rows.filter((r) => !cleared.has(String(r.id)) && !gone.has(PrerequisitesRules.of().lineageOf(r)));
    const ids = new Set(kept.map((r) => String(r.id)));
    for (const r of kept) {
      const p = String(r.parent ?? "");
      /*
       * 组号不是派单 id，不在 `ids` 里是正常的：清除某个任务不该让挂组的派单失去父节点。
       * 不排除组号会将“挂在组上”变成“孤儿节点”，看板上表现为突然断链。
       */
      if (p && !ids.has(p) && !NodeRefRules.of().isGroupRef(p)) r.parent = "";
      if (Array.isArray(r.after)) {
        r.after = r.after.filter((x) => String(x) === "*" || NodeRefRules.of().isGroupRef(String(x)) || ids.has(String(x)));
      }
    }
    return kept;
  }

  private emptyStats(): ForestTreeStats {
    return {
      total: 0,
      done: 0,
      failed: 0,
      running: 0,
      queued: 0,
      waiting: 0,
      review: 0,
      canceled: 0,
      remaining: 0,
      blocked: 0
    };
  }

  private countInto(stats: ForestTreeStats, n: ForestNodeView): void {
    stats.total += 1;
    stats[n.state] += 1;
    if (n.state !== "done" && n.state !== "canceled") stats.remaining += 1;
    if (n.blocked) stats.blocked += 1;
  }

  /**
   * 返回第一个未满足的前置 id，无则空串。判定统一走 `core/dispatch/deps`，视图不重复推导。
   * `"*"` 屏障不是具体节点，不计入卡点。
   *
   * 必须传组索引：组前置的满足条件是“整组完成”，缺索引时派单前置判定会将组号当作
   * 找不到的行而始终判定为未满足。组已取消或已全部完成，界面仍显示“等待 #G1”，
   * 与调度层（`groupSettled`）不一致。
   */

  private pendingPrereqOf(d: Dispatch, rows: Dispatch[], gidx: GroupIndex): string {
    return DependencyRules.of().firstBlocker(d, rows, gidx);
  }

  // 组节点在视图里要展示的派生信息。

  private walkTree(rootIds: string[], ctx: WalkContext): { nodes: ForestNodeView[]; maxDepth: number } {
    const nodes: ForestNodeView[] = [];
    const visited = new Set<string>();
    const limit = ctx.rows.size * 2 + 8;

    const walk = (id: string, depth: number, breakAt: string): void => {
      const d = ctx.rows.get(id);
      if (!d || visited.has(id) || nodes.length >= limit) return;
      visited.add(id);
      const step = ForestBuilder.of().stepOf(ctx, d, depth, breakAt);
      nodes.push(step.node);
      // 断链从失败节点或环上节点开始向下传递。
      for (const child of ForestBuilder.of().orderedKidsOf(ctx, id)) walk(child, depth + 1, step.chain);
    };

    for (const id of rootIds) walk(id, 0, "");
    const maxDepth = nodes.reduce((m, n) => Math.max(m, n.depth), 0);
    return {nodes, maxDepth};
  }

  /*
   * 一个节点与它向下传递的断链来源。
   * 断链来源为祖先失败或自身在环上；仅未启动的节点标 blocked，运行中或待验收的节点按自身状态显示。
   */
  private stepOf(ctx: WalkContext, d: Dispatch, depth: number, breakAt: string): {
    node: ForestNodeView;
    chain: string
  } {
    const id = String(d.id);
    const badge = ctx.groupOf.get(id);
    const state = ctx.stateOf(d);
    const ownBreak = state === "failed" || ctx.cycleSet.has(id);
    const chain = breakAt || (ownBreak ? id : "");
    const blocked = Boolean(chain) && (ownBreak || state === "queued" || state === "waiting");
    const info = ctx.infoOf?.(d) ?? {model: "", started_at: "", ended_at: ""};
    const waitingOn = !blocked && state === "waiting" ? ctx.stuckOf(d) : "";
    // 多前置的剩余总数与 waitingOn 同生命周期：断链受阻节点显示断链来源，不显示前置计数。
    const waitingCount = waitingOn ? ctx.waitCountOf(d) : 0;
    // 屏障不是具名节点，`stuckOn` 为空，但“还在等几个任务”要单独下发；
    // 只留一个空的等待说明，界面就退化成“排队中”。
    const barrier = !badge && !blocked && state === "waiting" ? ctx.barrierOf(d) : null;
    const origin = badge ? undefined : ctx.redispatchOf.get(id);
    const node: ForestNodeView = {
      id,
      kind: badge ? "group" : "dispatch",
      ...(badge ? {groupDone: badge.done, groupTotal: badge.total} : {}),
      ...(badge?.broken ? {groupBroken: badge.broken} : {}),
      ...(ctx.edgeOf.get(id) ? {edge: ctx.edgeOf.get(id)!} : {}),
      // 组节点不在任务编号表里，直接给未格式化的组号（`G1`），前端统一补零成 `#G01`。
      no: badge ? String(id) : (ctx.noOf?.(id) ?? ""),
      paused: !badge && Boolean((d as unknown as Record<string, unknown>).paused_at),
      title: this.ledgerTitle(d),
      state,
      status: String(d.status ?? ""),
      by: DispatchActorModel.of().showsActor(String(d.status ?? "")) ? DispatchActorModel.of().actorOf(d) : "",
      model: info.model,
      started_at: info.started_at,
      ended_at: info.ended_at,
      retries: ctx.retriesOf(d),
      ...(origin ? {redispatchOf: origin.from, redispatchReason: origin.reason} : {}),
      reason: ctx.reasonOf(d),
      childCount: badge ? badge.downstream : (ctx.children[id] ?? []).length,
      depth,
      parent: depth === 0 ? "" : (ctx.parentViewOf?.get(id) ?? PrerequisitesRules.of().parentOf(d)),
      // 失败节点自身的 `chain` 等于节点 id，不写入 `stuckOn`，避免显示为自环。
      stuckOn: blocked ? (chain === id ? "" : chain) : waitingOn,
      stuckOnNo: waitingOn ? (ctx.noOf?.(waitingOn) ?? "") : "",
      ...(waitingCount > 1 ? {stuckWaitCount: waitingCount} : {}),
      blocked,
      blockedBy: blocked ? chain : "",
      ...(barrier && barrier.alive > 0 ? {waitBarrier: barrier} : {}),
      inCycle: ctx.cycleSet.has(id),
      seq: ctx.seqOf.get(id) ?? 0,
    };
    return {node, chain};
  }

  // 同级节点的顺序与左栏任务队列同一规则：先按状态分组、再按任务号从大到小。
  private orderedKidsOf(ctx: WalkContext, id: string): string[] {
    return [...(ctx.children[id] ?? [])].sort((x, y) =>
      TaskOrderRules.of().compare(ForestBuilder.of().orderKeyOf(ctx, x), ForestBuilder.of().orderKeyOf(ctx, y)),
    );
  }

  // 组节点不在任务编号表里，`no` 给组号；读不出号时与其他无号节点一起排在末尾。
  private orderKeyOf(ctx: WalkContext, id: string): TaskOrderKey {
    const d = ctx.rows.get(id);
    const badge = ctx.groupOf.get(id);
    const paused = Boolean(d && (d as unknown as Record<string, unknown>).paused_at) && !badge;
    return {
      tier: TaskOrderRules.of().tierOfNode(d ? ctx.stateOf(d) : "done", paused),
      no: badge ? String(id) : (ctx.noOf?.(id) ?? ""),
      id,
    };
  }

  private emptyForestView(root: string, generatedAt: string): ForestView {
    return {
      root,
      empty: true,
      trees: [],
      totals: this.emptyStats(),
      anomalies: {cycles: [], orphans: [], unplaced: []},
      degraded: "",
      generatedAt,
    };
  }

  // 重派次数取 `attempt - 1`。`lineage` 为同支根节点共用，按 lineage 计数会将兄弟节点算成重派。

  private retriesMapOf(rows: Dispatch[]): Map<string, number> {
    const out = new Map<string, number>();
    for (const r of rows) {
      const attempt = Number((r as unknown as Record<string, unknown>).attempt ?? 1);
      out.set(String(r.id), Number.isFinite(attempt) ? Math.max(0, attempt - 1) : 0);
    }
    return out;
  }

  // 同一 lineage 里已有完成的尝试时，更早的失败记录视为已归并，不再计断链。

  private lineageDoneOf(rows: Dispatch[]): Set<string> {
    const out = new Set<string>();
    for (const r of rows) {
      const st = String(r.status ?? "");
      if (!DispatchStatusModel.of().isSettled(st)) continue;
      out.add(PrerequisitesRules.of().lineageOf(r));
    }
    return out;
  }

  private accessorsOf(rows: Dispatch[], gidx: GroupIndex): ForestAccessors {
    const pendingPrereq = (d: Dispatch): string => this.pendingPrereqOf(d, rows, gidx);
    const retriesOfMap = this.retriesMapOf(rows);
    const lineageDone = this.lineageDoneOf(rows);

    const stateOf = (d: Dispatch): ForestNodeState => {
      const status = String(d.status ?? "");
      if (status === DISPATCH_STATUS.claimed) return "running";
      if (status === DISPATCH_STATUS.reported || status === DISPATCH_STATUS.review) return "review";
      if (status === DISPATCH_STATUS.done) return "done";
      if (DispatchStatusModel.of().isFailed(status)) {
        const lin = PrerequisitesRules.of().lineageOf(d);
        return lineageDone.has(lin) ? "canceled" : "failed";
      }
      if (DispatchStatusModel.of().isSettled(status)) return "canceled";
      /*
       * `open` 及其它未知值：前置全部满足为 queued，还有未满足项为 waiting。
       * 这里必须用 `isReady`，不能用“第一个具名卡点”：`"*"` 屏障虽不是具体节点，
       * 却确实阻挡派发，按具名卡点判断会将其显示成“排队中”，易被理解为随时可执行。
       */
      return DependencyRules.of().isReady(d, rows, gidx) ? "queued" : "waiting";
    };

    // 组号给显示形态（`G1` -> `#G1`），由 `nodeRef.label` 统一补，界面不再自己拼。
    const stuckOf = (d: Dispatch): string => {
      const s = pendingPrereq(d);
      return s && NodeRefRules.of().isGroupRef(s) ? NodeRefRules.of().label(s) : s;
    };

    const reasonOf = (d: Dispatch): string => {
      const status = String(d.status ?? "");
      if (status === DISPATCH_STATUS.failed) return TreeShapeRules.of().failureReasonOf(d);
      // 已取消的派单同样给出原因。
      if (status === DISPATCH_STATUS.canceled) return this.closeReason(d);
      return "";
    };

    return {
      stateOf,
      stuckOf,
      // 多前置剩余总数与队列行同源；组、单前置与屏障在规则内返回 0。
      waitCountOf: (d) => DependencyRules.of().waitCountOf(d, rows, gidx),
      // 屏障计数与调度放行同源，界面只说规模，不凭空推断还剩几个任务。
      barrierOf: (d) => {
        const {alive, running, queued} = PrerequisitesRules.of().barrierOf(d, rows);
        return {alive, running, queued};
      },
      reasonOf,
      retriesOf: (d) => retriesOfMap.get(String(d.id)) ?? 0
    };
  }

  // 每个派单取 `started_at` 最新的工作进程，与左栏任务卡一致。

  private latestWorkerOf(root: string): Map<string, ReturnType<WorkersModel["listWorkers"]>[number]> {
    const out = new Map<string, ReturnType<WorkersModel["listWorkers"]>[number]>();
    for (const w of WorkersModel.of().listWorkers(root)) {
      const key = String(w.dispatch ?? "");
      if (!key) continue;
      const prev = out.get(key);
      if (!prev || String(w.started_at ?? "") > String(prev.started_at ?? "")) out.set(key, w);
    }
    return out;
  }

  /**
   * 每个派单的模型与起止时刻。`d.model` 仅在显式指定时有值，默认模型复用 `workerUsage` 从工作进程日志读取。
   * 启动时刻取认领时刻，未被认领时取建单时刻；结束时刻仅取终态时间，非终态留空，由前端计算时长。
   */

  private infoOfOf(
    root: string,
    rows: Dispatch[],
    latestWorker: Map<string, ReturnType<WorkersModel["listWorkers"]>[number]>,
  ): (d: Dispatch) => { model: string; started_at: string; ended_at: string } {
    return (d) => {
      const w = latestWorker.get(String(d.id));
      const declared = String((d as unknown as Record<string, unknown>).model ?? "");
      const model = declared || (w ? String(UsageService.of().workerUsage(w, rows, root).model ?? "") : "");
      return {
        model,
        started_at: String(d.claimed_at ?? "") || String(d.at ?? ""),
        ended_at: String(d.done_at ?? ""),
      };
    };
  }

  private walkContextOf(input: {
    byId: Map<string, Dispatch>;
    seqOf: Map<string, number>;
    forest: ReturnType<DispatchTreeRules["dispatchForest"]>;
    overlay: ForestOverlay;
    acc: ForestAccessors;
    infoOf: (d: Dispatch) => { model: string; started_at: string; ended_at: string };
    redispatchOf: Map<string, RedispatchOrigin>;
    noOf?: ((id: string) => string) | undefined;
  }): WalkContext {
    return {
      rows: input.byId,
      children: input.forest.children,
      seqOf: input.seqOf,
      stateOf: input.acc.stateOf,
      stuckOf: input.acc.stuckOf,
      waitCountOf: input.acc.waitCountOf,
      barrierOf: input.acc.barrierOf,
      reasonOf: input.acc.reasonOf,
      retriesOf: input.acc.retriesOf,
      cycleSet: new Set(input.forest.cycles.flat()),
      noOf: input.noOf,
      infoOf: input.infoOf,
      groupOf: input.overlay.groupOf,
      redispatchOf: input.redispatchOf,
      edgeOf: input.overlay.edgeOf,
      parentViewOf: input.overlay.parentViewOf,
    };
  }

  private sumStats(trees: ForestTreeView[]): ForestTreeStats {
    const totals = this.emptyStats();
    for (const t of trees) {
      totals.total += t.stats.total;
      totals.done += t.stats.done;
      totals.failed += t.stats.failed;
      totals.running += t.stats.running;
      totals.queued += t.stats.queued;
      totals.waiting += t.stats.waiting;
      totals.review += t.stats.review;
      totals.canceled += t.stats.canceled;
      totals.remaining += t.stats.remaining;
      totals.blocked += t.stats.blocked;
    }
    return totals;
  }

  // 降级说明：脏数据时说明处理方式，正常为空串。

  private degradedTextOf(forest: ReturnType<DispatchTreeRules["dispatchForest"]>): string {
    const parts: string[] = [];
    if (forest.cycles.length > 0) {
      const groupText = forest.cycles.map((g) => g.map((id) => id).join(" - ")).join("；");
      parts.push(`任务记录存在成环的父子关系（${groupText}）。这些节点归入异常树，调度不会处理这些节点。`);
    }
    if (forest.orphans.length > 0) parts.push(`${forest.orphans.length} 个节点的父节点不在记录里，按独立树处理。`);
    return parts.join("");
  }

  // 成环树与无根可达的节点一并收进降级树，不静默丢弃；树排序与左栏任务队列同一规则。

  private collectTrees(
    rows: Dispatch[],
    forest: ReturnType<DispatchTreeRules["dispatchForest"]>,
    walkCtx: WalkContext,
  ): { trees: ForestTreeView[]; unplaced: string[] } {
    const trees: ForestTreeView[] = [];
    const placed = new Set<string>();

    const pushTree = (rootIds: string[], cycle: boolean): void => {
      const built = this.walkTree(rootIds, walkCtx);
      if (built.nodes.length === 0) return;
      for (const n of built.nodes) placed.add(n.id);
      const stats = this.emptyStats();
      // 组是结构节点，不是任务：计入节点总数会让“还剩几项任务”多出几个虚假计数。
      for (const n of built.nodes) if (n.kind !== "group") this.countInto(stats, n);
      trees.push({
        rootId: built.nodes[0]?.id ?? rootIds[0] ?? "",
        // alive 只统计未阻塞且处于运行、排队、等待或验收状态的节点；断链子树节点不计入。
        alive: built.nodes.some(
          (n) =>
            !n.blocked &&
            (n.state === "running" || n.state === "queued" || n.state === "waiting" || n.state === "review"),
        ),
        cycle,
        maxDepth: built.maxDepth,
        stats,
        nodes: built.nodes,
      });
    };

    for (const id of forest.roots) pushTree([id], false);

    // 成环：每组环连同下游节点收进降级树。
    for (const group of forest.cycles) {
      if (group.every((id) => placed.has(id))) continue;
      pushTree(
        group.filter((id) => !placed.has(id)),
        true,
      );
    }

    const unplaced = rows.map((r) => String(r.id)).filter((id) => !placed.has(id));
    if (unplaced.length > 0) pushTree(unplaced, true);

    // 树按根节点的状态分组、再按根的任务号从大到小，与左栏任务队列同一规则。
    const keyOf = (t: ForestTreeView): TaskOrderKey => {
      const head = t.nodes[0];
      return {
        tier: TaskOrderRules.of().tierOfNode(String(head?.state ?? "done"), head?.paused === true),
        no: String(head?.no ?? ""),
        id: t.rootId,
      };
    };
    trees.sort((a, b) => TaskOrderRules.of().compare(keyOf(a), keyOf(b)));
    return {trees, unplaced};
  }

  /**
   * 从记录构建森林视图，纯读纯算。
   * 树与同级节点的顺序与左栏任务队列同一规则：先按状态分组，再按任务号从大到小。
   */

  build(root: string, noOf?: (id: string) => string): ForestView {
    const raw = DispatchReadsModel.of().readDispatches(root);
    const chain = TreeShapeRules.of().mergeChains(raw);
    const rows = this.dropCleared(chain.rows, this.clearedDispatches(root));
    const generatedAt = new Date().toISOString();
    if (rows.length === 0) return this.emptyForestView(root, generatedAt);

    const forest = DispatchTreeRules.of().dispatchForest(rows);
    const byId = new Map(rows.map((r) => [String(r.id), r] as const));
    const seqOf = new Map(rows.map((r, i) => [String(r.id), i] as const));
    const groups = GroupsModel.of().readGroups(root);
    /*
     * 成员索引与组状态均取记录原始数据：树里已归并的记录仍在成员表中，
     * 组判定才能与调度一致（16 个事项就是 16 个，不是按节点数另算一份）。
     */
    const gidx = GroupsModel.of().groupIndexOf(raw, groups);
    const groupStatus = new Map<string, GroupStatus | null>(
      groups.map((g) => [IdFormatUtils.of().normalizeGroupId(g.id), GroupGraphRules.of().groupStatusOf(g.id, raw, gidx)] as const),
    );
    const overlay = GroupOverlayView.of().applyGroupOverlay({
      rows, byId, seqOf, forest, groups, gidx, groupStatus, repOf: chain.repOf,
    });
    const walkCtx = this.walkContextOf({
      byId,
      seqOf,
      forest,
      overlay,
      acc: this.accessorsOf(rows, gidx),
      infoOf: this.infoOfOf(root, rows, this.latestWorkerOf(root)),
      redispatchOf: chain.originOf ?? new Map(),
      noOf,
    });
    const {trees, unplaced} = this.collectTrees(rows, forest, walkCtx);

    return {
      root,
      empty: false,
      trees,
      totals: this.sumStats(trees),
      anomalies: {cycles: forest.cycles, orphans: forest.orphans, unplaced},
      degraded: this.degradedTextOf(forest),
      generatedAt,
    };
  }

  // ---- 节点展示规则 ----

  // 本文件的阈值。调整参数时只需修改此处。

  private ledgerTitle(d: Dispatch): string {
    const v = (d as unknown as Record<string, unknown>).title;
    return DispatchTitleRules.of().titleOf({
      title: typeof v === "string" ? v : "",
      shard: d.shard,
      acceptance: d.acceptance,
      action: d.action,
    });
  }

  // 取消原因：取记录备注，用户取消且未写理由时按发起人给出说明。

  private closeReason(d: Dispatch): string {
    const note = TextUtils.oneLine(String(d.note ?? ""), ForestBuilder.LIMITS.maxReason);
    if (note) return note;
    if (!DispatchActorModel.of().isUserCanceled(d)) return "";
    return "用户取消";
  }
}
