// 任务池记录（`.capitalist/ledger/tasks.jsonl`）：一项“要做的任务”而不是“一次执行尝试”。

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {inbox, ledger as ledgerLoc} from "./PathLayoutModel";
import {IdMapModel} from "./IdMapModel";
import {IdLockModel} from "./IdLockModel";
import type {Dispatch} from "./DispatchReadsModel";
import {DISPATCH_STATUS} from "./DispatchStatusModel";


// 任务状态。
export const TASK_STATE = Object.freeze({
  pending: "pending",
  dispatched: "dispatched",
  submitted: "submitted",
  accepted: "accepted",
  failed: "failed",
  void: "void",
} as const);


export type TaskRecordState = (typeof TASK_STATE)[keyof typeof TASK_STATE];


// 一个任务项。
export interface TaskItem {
  // 任务号字符串（如 `"2"`），与 `no` 同值。
  id: string;
  // 任务号（正整数，对外编号 `#01` 里的数字）。建任务时发行，重派复用，保持稳定。
  no?: number;
  title: string;
  detail?: string;
  // AI 打的分类标签。
  tags: string[];
  state: TaskRecordState;
  // 最近一次承载该任务的派单。
  dispatch?: string;
  // 累计派过几次（重派会加）。
  attempts: number;
  shard?: string;
  created_at: string;
  updated_at: string;
  accepted_at?: string;
  note?: string;
  // 归并时被并进来的其他任务项（代表项才有）。
  merged_from?: string[];
  // 被归并项指向的代表项（`void` 状态下有值）。
  merged_into?: string;
}


// 派单号占位记录：号发行时追加，之后无论派单是否落成，该号均不再发放。
interface DispatchReserve {
  id?: string;
  taskNo?: number;
  seq?: number;
  at?: string;
}


// 汇总：这是“派了几项、验收了几项、还剩几项”的唯一出口。
export interface DispatchTally {
  total: number;
  // 已派出（含重试中）。
  dispatched: number;
  // 已上报，待验收。
  submitted: number;
  // 已验收。
  accepted: number;
  // 失败待重试。
  failed: number;
  // 人工关闭的。
  voided: number;
  // 尚未派出的。
  pending: number;
  // 未完成 = 总数 - 已验收 - 已关闭。
  remaining: number;
}


// 一批可归并的任务项。
export interface MergeGroup {
  // 代表项 id（保留的项）。
  keep: string;
  // 被并走的项 id。
  drop: string[];
  // 代表项的标题，供预览时识别。
  title: string;
}


// 状态优先级：越靠后越“有进展”，归并时保留进展最多的那条作为代表。
const STATE_RANK: Record<TaskRecordState, number> = {
  void: 0,
  pending: 1,
  failed: 2,
  dispatched: 3,
  submitted: 4,
  accepted: 5,
};

export class TasksModel {
  private static instance: TasksModel | null = null;

  static of(): TasksModel {
    return (TasksModel.instance ??= new TasksModel());
  }

  // 任务池文件路径。
  tasksPath(root: string): string {
    return ledgerLoc.tasks(root);
  }

  private nowIso(): string {
    return new Date().toISOString();
  }

  /**
   * 任务项唯一标识，即任务号（`"2"`）。
   *
   * 任务号自增、永不回收，是任务的唯一标识，不再有独立的内部键（原 `T-` 前缀已废弃）。
   */
  private taskIdOf(no: number): string {
    return String(no);
  }

  // 下一个任务号：已有任务号最大值 +1，从未分配过则从 1 起。
  private nextTaskNo(rows: TaskItem[], extra: readonly number[] = []): number {
    const used = [
      ...rows.map((t) => Number(t.no)),
      ...extra.map((n) => Number(n)),
    ].filter((n) => Number.isFinite(n) && n > 0);
    return used.length ? Math.max(...used) + 1 : 1;
  }

  // 读全部占位记录。坏行跳过。
  private readReserve(root: string): DispatchReserve[] {
    try {
      return JsonFileUtils.of().readJsonl<DispatchReserve>(ledgerLoc.dispatchReserve(root)).filter(
        (r) => r && typeof r.id === "string",
      );
    } catch {
      return [];
    }
  }

  // 已经发行过的任务号（占位记录里的），供 `nextTaskNo` 避开。
  private reservedTaskNos(root: string): number[] {
    return TasksModel.of().readReserve(root)
      .map((r) => Number(r.taskNo))
      .filter((n) => Number.isFinite(n) && n > 0);
  }

  /**
   * 占住一个派单号。
   *
   * 写占位是一次追加，落在算号的同一临界区内：号离开临界区时已经被占用，后来者读到的最大值
   * 必然包含该号，因此不会出现同一编号被重复分配。派单最终未落成也不回收该号，
   * 与“任务号、派单号只增不复用”一致。
   */
  private reserveDispatchNo(root: string, id: string, taskNo: number, seq: number): void {
    JsonFileUtils.of().appendJsonl(ledgerLoc.dispatchReserve(root), {
      id,
      taskNo,
      seq,
      at: TasksModel.of().nowIso(),
    } satisfies DispatchReserve);
  }

  // 读全部任务项。坏行跳过，一行脏数据不该让整份清单不可读。
  readTasks(root: string): TaskItem[] {
    return JsonFileUtils.of().readJsonl<TaskItem>(TasksModel.of().tasksPath(root)).filter(
      (t) => t && typeof t.id === "string" && t.id.length > 0 && typeof t.title === "string",
    );
  }

  private writeAll(root: string, rows: TaskItem[]): void {
    JsonFileUtils.of().writeJsonl(TasksModel.of().tasksPath(root), rows);
  }

  // 派单号里的任务号（`2-3` -> 2）；非新格式返回 0。
  taskNoOfDispatchId(dispatchId: string): number {
    const m = /^(\d+)-(\d+)$/.exec(String(dispatchId ?? ""));
    return m ? Number(m[1]) : 0;
  }

  /**
   * 该任务号在派单记录里已派出的最大派发序（`2-1`、`2-2`… 里 `-` 后的最大值）。权威来源是记录中实际写入磁盘的派单，
   * 不是任务项的 `attempts`：`attempts` 只在 `ensureTaskForDispatch` 里 +1，若某次重派生成了号却未走完 ensure
   * （并发、异常、短路），`attempts` 会落后，下一次重派就会占用同一个派单号。直接统计记录中的派单，序列永不回退、不重复。
   * @returns 已存在的最大派发序；该任务号尚无派单时返回 0。
   */
  private maxDispatchSeqOf(root: string, no: number): number {
    const prefix = `${Math.trunc(no)}-`;
    let maxSeq = 0;
    const take = (id: unknown): void => {
      const s = String(id ?? "");
      if (!s.startsWith(prefix)) return;
      const m = /^(\d+)-(\d+)$/.exec(s);
      if (m) maxSeq = Math.max(maxSeq, Number(m[2]));
    };
    try {
      for (const d of JsonFileUtils.of().readJsonl<{ id?: string }>(inbox.dispatch(root))) take(d?.id);
    } catch {
      // 记录读不到只影响派发序推断；此时回退到 0，由调用方决定是否降级。
    }
    // 占位记录同样是已发行的号：派单未落成也不能将该序号重复分配。
    for (const r of TasksModel.of().readReserve(root)) take(r.id);
    return maxSeq;
  }

  /**
   * 为一个派单确定任务号与派发序，返回派单号（保存形式 `2-3`，不带 `#`）。这是「任务号 + 派发序」的唯一发行点，
   * 派单号本身编码任务号，`ensureTaskForDispatch` 据此对齐，不再靠 `thread-no.json` 事后映射。
   * 新任务与重派由 `originDispatchId` 显式表达，不靠分片猜测：默认即新任务（`nextTaskNo`，派发序从 1 起）；
   * 给定值表示对原派单的重派，沿用原任务号，派发序按记录里该任务号的最大派发序 +1（不依赖 `attempts`）。
   * 分片相同不代表同一任务：不分片时可以连续派出多个互不相干的临时派单，只有调用方明确说「这是重派」才复用任务号。
   */
  resolveDispatchNo(
    root: string,
    originDispatchId?: string,
  ): { no: number; attempt: number; dispatchId: string } {
    /*
     * 重派：按原派单号反解任务号并复用，派发序按“已存在的最大派发序 +1”。
     *
     * 锁键带任务号（`dispatch-2`）：同一任务的重派串行，不同任务的重派互不排队。
     * 锁内完成“算号 + 写占位”，号出临界区即被占用。
     */
    const originNo = originDispatchId ? TasksModel.of().taskNoOfDispatchId(originDispatchId) : 0;
    if (originNo > 0) {
      return IdLockModel.of().withNoLock(root, `dispatch-${originNo}`, () => {
        const rows = TasksModel.of().readTasks(root);
        /*
         * 派发序取“派单记录与占位记录的最大序”与“任务项 attempts”两者的较大值：
         *   - 记录与占位是权威（号一旦发行就计入，不会因 attempts 未同步而回退或重复）；
         *   - attempts 作为后备（任务项已登记但号尚未写入磁盘的窗口内，仍能正确递增）。
         */
        const task = rows.find((t) => Number(t.no) === originNo);
        const attempt = Math.max(TasksModel.of().maxDispatchSeqOf(root, originNo), task?.attempts ?? 0) + 1;
        const dispatchId = `${originNo}-${attempt}`;
        TasksModel.of().reserveDispatchNo(root, dispatchId, originNo, attempt);
        return {no: originNo, attempt, dispatchId};
      });
    }
    /*
     * 新任务：发行新任务号，第一次派发。
     *
     * 任务号是全局主键，必须由全局锁 `task-no` 发行；临界区内同时读任务记录与占位记录取最大值，
     * 并立刻占住该号，杜绝两个入口同时算出同一个任务号。
     */
    return IdLockModel.of().withNoLock(root, "task-no", () => {
      const rows = TasksModel.of().readTasks(root);
      const no = TasksModel.of().nextTaskNo(rows, TasksModel.of().reservedTaskNos(root));
      const dispatchId = `${no}-1`;
      TasksModel.of().reserveDispatchNo(root, dispatchId, no, 1);
      return {no, attempt: 1, dispatchId};
    });
  }

  /**
   * 为一个派单确保有任务项（幂等）。
   *
   * 已存在（同一 `dispatch`）就原样返回，不重复建。新派单建一条 `dispatched`。
   * 任务号从派单号（`2-3`）解析，与 {@link resolveDispatchNo} 对齐，不重算。
   */
  ensureTaskForDispatch(root: string, d: Dispatch): TaskItem {
    const rows = TasksModel.of().readTasks(root);
    const hit = rows.find((t) => t.dispatch === d.id);
    if (hit) return hit;

    const no = TasksModel.of().taskNoOfDispatchId(String(d.id));
    /*
     * 新格式派单号（`2-3`）编码了任务号：按任务号找已有任务项复用，找不到就新建一条。
     * 重派（同一任务号的第 N 次派发）因此关联到同一任务项、`attempts` 累计，而不是每次均新建。
     * 不按分片判定“同一任务”：不分片时可以派多个互不相干的任务，这些任务均无分片，
     * 却不是同一件事。
     */
    const sameTask = no > 0 ? rows.find((t) => Number(t.no) === no) : undefined;
    if (sameTask) {
      const next: TaskItem = {
        ...sameTask,
        dispatch: d.id,
        state: TASK_STATE.dispatched,
        attempts: (sameTask.attempts ?? 0) + 1,
        updated_at: TasksModel.of().nowIso(),
      };
      TasksModel.of().writeAll(root, rows.map((t) => (t.id === sameTask.id ? next : t)));
      IdMapModel.of().registerDispatch(root, Number(next.no) || no, next.attempts);
      return next;
    }

    const raw = String((d as unknown as { title?: string }).title ?? "").trim() || d.action;
    const no2 = no > 0 ? no : TasksModel.of().nextTaskNo(rows);
    const item: TaskItem = {
      id: TasksModel.of().taskIdOf(no2),
      no: no2,
      title: raw.length > 80 ? `${raw.slice(0, 78)}…` : raw,
      detail: String(d.action ?? ""),
      tags: Array.isArray(d.tags) ? d.tags : [],
      state: TASK_STATE.dispatched,
      dispatch: d.id,
      attempts: 1,
      ...(d.shard ? {shard: d.shard} : {}),
      created_at: TasksModel.of().nowIso(),
      updated_at: TasksModel.of().nowIso(),
    };
    JsonFileUtils.of().appendJsonl(TasksModel.of().tasksPath(root), item);
    IdMapModel.of().registerTask(root, no2, item.title);
    IdMapModel.of().registerDispatch(root, no2, item.attempts);
    return item;
  }

  // 按派单的新状态同步任务项。
  syncTaskForDispatch(root: string, d: Dispatch): void {
    const rows = TasksModel.of().readTasks(root);
    const idx = rows.findIndex((t) => t.dispatch === d.id);
    if (idx < 0) return;
    const cur = rows[idx] as TaskItem;

    /**
     * 派单状态 -> 任务池状态的转换表。
     *
     * 这不是状态判定：派单状态属于哪一类（已收尾 / 进行中 / 可派发 / 失败）由
     * `DispatchStatusModel` 判定，本处只做“派单生命周期”到“任务池规则”的
     * 跨域映射，两者不是同构关系（例如 `closed` 在任务池里记 `void`）。
     */
    const map: Record<string, TaskRecordState> = {
      [DISPATCH_STATUS.open]: TASK_STATE.dispatched,
      [DISPATCH_STATUS.claimed]: TASK_STATE.dispatched,
      [DISPATCH_STATUS.reported]: TASK_STATE.submitted,
      [DISPATCH_STATUS.review]: TASK_STATE.submitted,
      [DISPATCH_STATUS.done]: TASK_STATE.accepted,
      [DISPATCH_STATUS.failed]: TASK_STATE.failed,
      [DISPATCH_STATUS.canceled]: TASK_STATE.void,
    };
    const nextState = map[String(d.status)] ?? cur.state;
    if (nextState === cur.state && cur.note === (d.note ?? cur.note)) return;

    const next: TaskItem = {
      ...cur,
      state: nextState,
      updated_at: TasksModel.of().nowIso(),
      ...(nextState === TASK_STATE.accepted ? {accepted_at: TasksModel.of().nowIso()} : {}),
      ...(d.note ? {note: String(d.note).slice(0, 500)} : {}),
    };
    rows[idx] = next;
    TasksModel.of().writeAll(root, rows);
  }

  taskSummary(root: string): DispatchTally {
    const rows = TasksModel.of().readTasks(root);
    const count = (s: TaskRecordState): number => rows.filter((t) => t.state === s).length;
    const accepted = count(TASK_STATE.accepted);
    const voided = count(TASK_STATE.void);
    return {
      total: rows.length,
      dispatched: count(TASK_STATE.dispatched),
      submitted: count(TASK_STATE.submitted),
      accepted,
      failed: count(TASK_STATE.failed),
      voided,
      pending: count(TASK_STATE.pending),
      remaining: rows.length - accepted - voided,
    };
  }

  // 人工关闭一项（已不在池中）。
  voidTask(root: string, id: string, note = ""): TaskItem | null {
    const rows = TasksModel.of().readTasks(root);
    const idx = rows.findIndex((t) => t.id === id);
    if (idx < 0) return null;
    const next: TaskItem = {
      ...(rows[idx] as TaskItem),
      state: TASK_STATE.void,
      updated_at: TasksModel.of().nowIso(),
      ...(note ? {note} : {}),
    };
    rows[idx] = next;
    TasksModel.of().writeAll(root, rows);
    return next;
  }

  // 人工新建一项（动态追加的需求，尚无对应派单时用）。
  createTask(
    root: string,
    input: { title: string; detail?: string; tags?: string[] },
  ): TaskItem {
    // 手动建任务也要使用同一把任务号锁：任务号是全局主键，不能与派单路径各自取号。
    return IdLockModel.of().withNoLock(root, "task-no", () => {
      const rows = TasksModel.of().readTasks(root);
      const no = TasksModel.of().nextTaskNo(rows, TasksModel.of().reservedTaskNos(root));
      const item: TaskItem = {
        id: TasksModel.of().taskIdOf(no),
        no,
        title: input.title.slice(0, 120),
        ...(input.detail ? {detail: input.detail} : {}),
        tags: input.tags ?? [],
        state: TASK_STATE.pending,
        attempts: 0,
        created_at: TasksModel.of().nowIso(),
        updated_at: TasksModel.of().nowIso(),
      };
      JsonFileUtils.of().appendJsonl(TasksModel.of().tasksPath(root), item);
      return item;
    });
  }

  // 一行摘要，给 `capitalist status` / 看板直接贴。
  summaryLine(s: DispatchTally): string {
    return (
      `任务池 ${s.total} 项 | 已派 ${s.dispatched} | 待确认 ${s.submitted} | ` +
      `已验收 ${s.accepted} | 失败待重试 ${s.failed} | 已关闭 ${s.voided} | 未完成 ${s.remaining}`
    );
  }


  // 执行归并：代表项记 `merged_from`，其余项转 `void` 并指向代表项。
  applyMerges(root: string, groups: MergeGroup[]): number {
    if (groups.length === 0) return 0;
    const rows = TasksModel.of().readTasks(root);
    const byId = new Map(rows.map((t) => [t.id, t] as const));
    let changed = 0;
    for (const g of groups) {
      const keep = byId.get(g.keep);
      if (!keep) continue;
      const merged = [...(keep.merged_from ?? [])];
      for (const id of g.drop) {
        if (!byId.get(id)) continue;
        if (!merged.includes(id)) merged.push(id);
        changed += 1;
      }
      byId.set(g.keep, {
        ...keep,
        merged_from: merged,
        updated_at: TasksModel.of().nowIso(),
      });
      for (const id of g.drop) {
        const it = byId.get(id);
        if (!it) continue;
        byId.set(id, {
          ...it,
          state: TASK_STATE.void,
          merged_into: g.keep,
          note: `已归并到 ${g.keep}（同义重复）`,
          updated_at: TasksModel.of().nowIso(),
        });
      }
    }
    TasksModel.of().writeAll(root, rows.map((t) => byId.get(t.id) ?? t));
    return changed;
  }
}
