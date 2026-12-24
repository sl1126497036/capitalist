/**
 * 派单记录的读取投影：size+mtime 缓存、暂停/进行中/队首筛选，以及队列顺序。父子树（森林、后代、树边校验）在
 * `model/rules/DispatchTreeRules.ts`，本文件只提供其用到的 `DispatchForest` / `TreeEdgeCheck` 视图类型。
 * 只读 `inbox/dispatch.jsonl`，不写入；写入派单使用 `model/record/DispatchModel.ts`。
 */

import {statSync} from "node:fs";


import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {DISPATCH_STATUS, DispatchStatusModel, type DispatchStatus} from "./DispatchStatusModel";
import {DispatchActorModel} from "./DispatchActorModel";
import {inbox} from "./PathLayoutModel";
import {PrerequisitesRules} from "../rules/PrerequisitesRules";
import {TasksModel} from "./TasksModel";


// 派单状态。`claimed` 表示工作进程已认领且尚未结束。取值与类型见 `./dispatchState`。
export type {DispatchStatus} from "./DispatchStatusModel";


/**
 * 暂停标记的来源：`all` 调度暂停（门闩）、`dispatch` 用户对单条派单的暂停、`ask` 按问题挂起、
 * `guard` 为待用户裁决的权限申请挂起、`user` 为监工转用户决策后等答复。
 * 门闩消失后由主循环兜底清除的只有 `all`，其余来源各有解除入口。
 */
export type PauseScope = "all" | "dispatch" | "ask" | "guard" | "user";


// 一个派单。写入 `.capitalist/inbox/dispatch.jsonl`。
export interface Dispatch {
  id: string;
  at: string;
  // 派单要执行的动作。由派单方写入，引擎不生成。
  action: string;
  /**
   * 本派单的验收判据：判定完成的标准。随派单下发给工作进程，也是调度层驳回的依据。
   * 空表示未声明，调度层按产出物证据判定。
   */
  acceptance?: string;
  /**
   * 后续动作：派单通过后先执行的动作。目前只认 `review`，即复核整批目标有无缺口。
   * 未写时按常规收尾。
   */
  next?: string;
  status: DispatchStatus;
  // 分片标识。同分片的派单串行，空表示占用整条并发线。
  shard?: string;
  worker?: string;
  session?: string;
  claimed_at?: string;
  done_at?: string;
  note?: string;
  // `stage` 是阶段机制遗留的历史值，只读兼容，不再写入。
  source?: "plan" | "requeue" | "reverify" | "adhoc" | "stage";
  /**
   * 建单时的弱优先标记。仅人工命令行派单、诊断/修复、失败重试等插入路径写入；
   * 监工常规 `dispatch` 不写，按普通 FIFO 与依赖调度。
   * 排序只高于普通单，不腾槽、不越过依赖；队首与立即执行分别看 `front_at`、`promoted_at`。
   */
  urgent?: boolean;
  /**
   * 手动置顶的时刻（ISO）。只有用户在看板上点击“立即执行”或 `capitalist promote` 时才写。
   *
   * 与 `urgent` 分开记录是因为两者语义不同：`urgent` 只是建单时的排序权重，
   * 同档内按记录顺序排队；`promoted_at` 表示“用户将派单提到队首”并可抢占槽位，
   * 调度层按 `promoted_at` 倒序取派单，后点击的先派发。缺少该字段的旧记录不受影响。
   */
  promoted_at?: string;
  front_at?: string;
  // 将派单插到队首的操作人（`user` / `supervisor`），与 `promoted_by` 同规则。
  front_by?: string;
  // 置顶操作人：`user`（命令行 / 看板按钮）或调用方自报的来源。
  promoted_by?: string;
  // 让位的时刻（ISO）。“立即执行”会释放并发名额：运行中的派单退回排队，立即执行会跳过排队中的派单；
  // 两类派单均写入该字段，界面据此标“已让位”；两类派单既未失败也未被撤销，由 `PreemptModel` 在立即执行派单结束后清理。
  yielded_at?: string;
  // 让位的目标派单（立即执行派单的派单 id）。
  yielded_by?: string;
  // 恢复顺序（从 0 起，数值小的先恢复）。
  yield_rank?: number;
  /**
   * 结构变更退回的时刻（ISO）。
   *
   * 中途插入改变了派单的上游，正在按旧上游开展的工作需要退回重做。与让位分开记录：
   * 让位是“排在其他派单后面”，结构退回是“产出作废、要按新结构重做”，
   * 两套语义共用标记会让界面将“待重做”显示成“已让位”，恢复顺序也会互相干扰。
   * 工作进程重新领取派单时清除（见 `claimDispatch`）。
   */
  restructured_at?: string;
  /**
   * 暂停时刻（ISO）。非空表示派单处于暂停：不派发，`capitalist next` 不会领取，
   * 但仍占用所属分片，避免判定为“未派发”而重复建立派单。
   *
   * 与 `yielded_at` 的区别：让位是插队引起的临时排队，由调度自动恢复；
   * 暂停是用户的意图，只能由 `capitalist wake --user`（或看板唤醒）解除。
   */
  paused_at?: string;
  // 暂停来源：`startup`（启动冻结）、`board`、`user`、`supervisor`。
  paused_by?: string;
  // 暂停原因，供看板与命令行原样展示。
  paused_reason?: string;
  /**
   * 暂停标记的来源，见 {@link PauseScope}。旧记录没有该字段，按调度暂停处理。
   */
  paused_scope?: PauseScope;
  /**
   * 暂停期间是否继续占用一个并发名额。只有会话面板的“暂停”会写：进程已结束但名额保留，
   * 恢复时同一会话直接继续运行，不排到队列后面。调度暂停、启动冻结不占用名额——两者已挡住整轮调度。
   */
  slot_held?: boolean;
  /**
   * 下一次启动工作进程属于提问答复或权限裁决后的原地续接。
   * 仅用于抑制看板上的“启动进程”痕迹，进程真正拉起后立即清除；来源记在 `resume_reason`。
   */
  silent_start?: boolean;
  /** 原地续接的来源：提问答复或权限裁决恢复。仅 `silent_start` 为真时写入，随启动清除。 */
  resume_reason?: "ask_answer" | "guard_release";
  /**
   * 暂停前所处的执行态，恢复调度时据此还原。
   *
   * `running` 的派单在暂停时退回 `open`（进程已停，保留 `claimed` 会让回收判定视为进程丢失），
   * 只有 `paused_from` 记录派单原本的运行状态。界面不展示本字段，`cancel` 与 `wake` 会清理该字段。
   */
  paused_from?: "running" | "retry" | "queued" | "review";
  /**
   * 最近一次用户点名唤醒的时刻（ISO）。
   *
   * 全局暂停期间，监工每轮补暂停标记时跳过已单独解除暂停的派单，避免唤醒答复与界面不一致。
   */
  wake_at?: string;
  /**
   * 同一分片的第几次派发，从 1 起。失败重派时递增，调度层据此计算退避间隔。
   */
  attempt?: number;
  /**
   * 待确认截止时间（ISO）。只有 `status === "review"` 时有值：
   * 到期后无人确认即自动结束。
   */
  review_until?: string;
  /** 树边：父派单 id。父节点完成后，派单才允许启动（多节点结构，见 {@link dispatchForest}）。 */
  parent?: string;
  parent_reason?: string;
  after?: string[];
  /**
   * 所属分组（组号，保存为 `G1`）。空表示不属于任何组。
   *
   * 组是树上的结构节点（见 `GroupsModel`）：组内成员并行，组整体作为后继的前置。
   * 与 `parent` 分工明确：`group` 表示派单所属的组，`parent` 表示派单等待谁完成。
   * 下游接入组时写入 `parent: "G1"` 且不写 `group`；组成员写 `group: "G1"`，`parent` 留给组的上游。
   */
  group?: string;

  /**
   * 接替的目标派单 id（以 `SUPERSEDE:` 形式保存）。
   *
   * 语义是“本派单顶替另一项任务”，不是新增任务。组判定把本派单与被接替的派单合并为同一任务
   * （见 `GroupGraphRules` 的 `groupItemsOf`），因此补派不会增加组成员数。
   * 建立派单时校验同组、目标已结束；重派与重开继承 `supersedes`。
   */
  supersedes?: string;

  retry_accept?: string;

  retry_context?: string;

  // 上报时刻（`markReported` 写）：监工据此判断“上报后多久尚未裁决”。
  reported_at?: string;
  // 上报后无人裁决、被退回重排的次数。到上限后停在 reported 等人工，见 `sweepReported`。
  stale_sweeps?: number;
  // 工作进程报完成时写的说明，确认后转成正式结束 note。
  review_note?: string;
  /**
   * 监工打回结论（`review_rejected_inline` / `review_rejected_reopened` 时写入）。
   * 与 `review_note` 分开：后者是工作进程的申报正文，每次上报都会覆盖；
   * 重派验收段只认本字段，避免把申报正文误标成“上次打回的结论”。
   */
  reject_note?: string;
  /**
   * 上报等裁决期间监工答复的内容：等待裁决期间进程阻塞在 `capitalist report` 的等待循环里，
   * 不领取指令，写入插话队列的答复结案后调度层会视为无处投递。答复记录在此处，随裁决理由交回，用完即清除。
   */
  pending_reply?: string;
  // 操作人：产生状态的是用户还是监工。只有完成与取消有意义（见
  // `DispatchActorModel.showsActor`）；旧记录拆在 `closed_by` / `canceled_by` / `done_by` 上，读入时统一。
  by?: string;
  // 旧记录的结束时刻与发起人，只在读入时作为兜底，新记录不写入。
  closed_at?: string;
  closed_by?: string;
  canceled_by?: string;
  done_by?: string;
  atts_inherited?: string[];
  atts?: string[];
  /**
   * 派单由哪条用户消息发出（消息标识 `2-U2W-<毫秒>`）。
   *
   * 附件归属的权威键：派发前按派单回查对应消息自身的 `atts`，调度层会剔除正文其他位置出现的路径。
   * 旧记录缺少该字段时回退到 `atts`，仍无才从正文解析。
   */
  src_msg?: string;
  // 合并后的派单累计的来源消息标识（每追加一条同类需求记录一个）。
  src_msgs?: string[];
  added_reqs?: string[];
  // 派生链：同一链上首次派单的 id。
  lineage?: string;
  // `respawned`：已按换做法的裁决新建派单，原派单不再重派。
  retry_verdict?: "pending" | "retry" | "give_up" | "hold" | "respawned";
  retry_why?: string;
  // 截至本次决定，同一派生链已经重试过几次。
  retry_count?: number;
  cascade_from?: string;
  // 级联判定失败的时刻（ISO）。与 `done_at` 分开：`done_at` 是派单自身的生命周期终点。
  cascade_at?: string;
  cascade_resets?: number;
  role?: "work" | "diagnose" | "fix";
  /**
   * 分类标签，由 AI 在派单时添加（不是固定枚举）。
   *
   * 两个用途：工作进程会话按第一个标签分组（同一类工作共用一条上下文，才具备复用价值），
   * 看板按标签分组显示。无标签的派单归入 `misc` 组，仍然可用，只是复用价值低。
   */
  tags?: string[];
  // 绑定的任务池条目 id（见 `TasksModel`）。默认表示派单不属于任务池。
  task?: string;
}


// 本模块的可变状态。模块外不可见。
const state = {
  /**
   * 派单记录的进程内缓存，所有读取路径的基础：`/api/metrics`、`/api/threads`、`/api/thread`、`/api/capitalist-chat`
   * 与监工每拍的状态维护均要读整份记录再逐行解析，而记录已 1.4 MB、一千多行，前端又按 2~5 秒轮询三四个接口；
   * 监工是单线程，此类解析与调度竞争同一个线程，重复解析直接表现为界面卡顿。
   * 记录只追加不重写（改状态也是整份写回，size 会变），因此 `size + mtime` 变化时就重新读取。返回浅拷贝数组：
   * 调用方常 `rows[idx] = next` 后整份写回，共享同一数组会污染缓存；元素按只读使用，需要修改时先复制为 `{...cur}`。
   */
  dispatchCache: null as { root: string; key: string; rows: Dispatch[] } | null,
};


// 森林视图：一棵树一个根，`children` 是直接子节点，`depth` 是相对根的层数。
export interface DispatchForest {
  // 无父节点的节点（含父节点不在记录里的孤立节点），按记录顺序。
  roots: string[];
  // 父 id -> 直接子 id[]，按记录顺序。
  children: Record<string, string[]>;
  // 节点 id -> 层数（根为 0）；落在环上的节点为 -1。
  depth: Record<string, number>;
  // 成环的节点组，每组从回边指向的节点开始。
  cycles: string[][];
  // 父节点在记录里找不到的节点。
  orphans: string[];
}


// 树边校验结果。`code` 供程序使用，`reason` 供人阅读。
export interface TreeEdgeCheck {
  ok: boolean;
  code: "" | "missing_parent" | "closed_parent" | "dead_parent" | "self_parent" | "cycle" | "missing_reason";
  reason: string;
}

export class DispatchReadsModel {
  private static instance: DispatchReadsModel | null = null;

  static of(): DispatchReadsModel {
    return (DispatchReadsModel.instance ??= new DispatchReadsModel());
  }

  // 派单队列文件的绝对路径：`<root>/.capitalist/inbox/dispatch.jsonl`。
  dispatchPath(root: string): string {
    return inbox.dispatch(root);
  }

  /**
   * 读全部派单记录，按文件中的先后顺序返回。
   *
   * 格式错误的行跳过，不影响其余记录。
   */
  readDispatches(root: string): Dispatch[] {
    const file = DispatchReadsModel.of().dispatchPath(root);
    let key = "";
    try {
      const st = statSync(file);
      key = `${st.size}:${st.mtimeMs}`;
    } catch {
      // 记录尚未建立：返回空队列，不写入缓存（文件建好后须能读到新记录）
      return [];
    }
    if (state.dispatchCache && state.dispatchCache.root === root && state.dispatchCache.key === key) {
      return state.dispatchCache.rows.slice();
    }
    const rows = JsonFileUtils.of().readJsonl<Dispatch>(file).map((d) => DispatchReadsModel.of().normalizeRow(d));
    state.dispatchCache = {root, key, rows};
    return rows.slice();
  }

  /**
   * 旧记录归一：取消的三种写法（closed / superseded / canceled）视为同一状态，
   * 旧记录的 closed_by / closed_at 迁移到 `by` 与 `done_at`。读到的每一行均只有一套语义。
   */
  private normalizeRow(d: Dispatch): Dispatch {
    const status = DispatchStatusModel.of().canonical(String(d.status ?? ""));
    const by = DispatchActorModel.of().actorOf(d);
    const stale = d.canceled_by !== undefined || d.closed_by !== undefined || d.closed_at !== undefined || d.done_by !== undefined;
    if (status === String(d.status ?? "") && !stale) return d;
    const next: Dispatch = {...d, status: status as Dispatch["status"]};
    if (by) next.by = by;
    if (!next.done_at && d.closed_at) next.done_at = d.closed_at;
    delete next.canceled_by;
    delete next.closed_at;
    delete next.closed_by;
    delete next.done_by;
    return next;
  }

  /**
   * 同一条派生链上被后续派单接续的派单 id：链按 `lineage` 归并，链内按 `attempt` 取最后一次派单。
   * 已被接续的上报派单不能退回重派，否则同一条链会并行运行两次。
   */
  chainReplacedIds(rows: Dispatch[]): Set<string> {
    const latest = new Map<string, Dispatch>();
    for (const d of rows) {
      const key = String(d.lineage ?? d.id);
      const cur = latest.get(key);
      if (!cur || Number(d.attempt ?? 0) >= Number(cur.attempt ?? 0)) latest.set(key, d);
    }
    const out = new Set<string>();
    for (const d of rows) {
      const top = latest.get(String(d.lineage ?? d.id));
      if (top && top.id !== d.id) out.add(String(d.id));
    }
    return out;
  }

  /**
   * 被重派接替的派单 id：后续记录在 `supersedes` 上指向原派单。
   *
   * 接替会发新任务号，与被接替的派单不共 `lineage`，因此 {@link chainReplacedIds} 无法识别；
   * 两者合起来构成“不再是当前有效派单”的全集。
   */
  supersededIds(rows: Dispatch[]): Set<string> {
    const out = new Set<string>();
    for (const d of rows) {
      const sup = String((d as { supersedes?: unknown }).supersedes ?? "").replace(/^#/, "").trim();
      if (sup) out.add(sup);
    }
    return out;
  }

  /**
   * 生成派单号：任务号 + 派发序，保存为 `2-3`（不带 `#`）。
   *
   * 任务号与派发序由 {@link resolveDispatchNo} 统一发行，派单号编码任务号。
   *
   * @param originDispatchId 重派时传入原派单号，复用原派单的任务号、派发序 +1；新任务不传，分配新任务号。
   */
  newDispatchId(root: string, originDispatchId?: string): string {
    return TasksModel.of().resolveDispatchNo(root, originDispatchId).dispatchId;
  }

  // 派单是否被暂停。只看标记，不看状态：暂停是用户的意图，不随执行状态迁移丢失。
  dispatchPaused(d: Pick<Dispatch, "paused_at"> | null | undefined): boolean {
    return Boolean(d && String(d.paused_at ?? "").trim());
  }

  // 全部处于暂停、且尚未结束的派单。
  pausedDispatches(root: string): Dispatch[] {
    return DispatchReadsModel.of().readDispatches(root).filter(
      (d) =>
        DispatchReadsModel.of().dispatchPaused(d) &&
        d.status !== DISPATCH_STATUS.done &&
        d.status !== DISPATCH_STATUS.canceled,
    );
  }

  // 全部尚未结束的派单：open（等待领取）或 claimed（已领取执行中）。分片并行时会有多个。
  activeDispatches(root: string): Dispatch[] {
    /*
     * `reported` 也算进行中：工作进程上报完成后，是否结束由监工裁决。
     * 裁决之前派单不算完成，也不能另派一个派单做同一件事。
     */
    return DispatchReadsModel.of().readDispatches(root).filter(
      (d) =>
        d.status === DISPATCH_STATUS.open ||
        d.status === DISPATCH_STATUS.claimed ||
        d.status === DISPATCH_STATUS.reported,
    );
  }

  // 最后一个尚未结束的派单。只用于判断是否存在进行中的工作；需要逐条处理派单时使用 activeDispatches。
  activeDispatch(root: string): Dispatch | undefined {
    return DispatchReadsModel.of().activeDispatches(root).pop();
  }
}
