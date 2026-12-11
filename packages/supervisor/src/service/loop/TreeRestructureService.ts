/** 任务树重构的四步执行：冻结 → 核对并更正 → 合并 → 核对后解冻，入口只有 `runRestructure`。
 *  冻结写 `runtime/restructure.json`（不是 `pause.json`）：退回运行中的工作进程、冻结期不再启动新进程，但派单队列不被阻断；
 *  解冻前先核对前后对照与冻结期无新进程，再删标记放行。一次执行在 `ledger/restructure.jsonl` 记一行，是完整执行的可回查入口。 */

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {SleepUtils} from "../../kernel/util/SleepUtils";
import {ProcessStore} from "../../domain/worker/ProcessStore";
import {ledger as ledgerLoc} from "../../model/record/PathLayoutModel";
import {LedgerModel} from "../../model/record/LedgerModel";
import {PauseModel} from "../../model/record/PauseModel";
import {WORKER_STATUS, WorkersModel, WorkerRecord} from "../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";
import {
  TreeRestructureRules,
  type RestructureInput,
  type RestructurePlan,
  type RowSnapshot
} from "../../model/rules/TreeRestructureRules";
import {GroupsModel} from "../../model/record/GroupsModel";
import {TasksModel} from "../../model/record/TasksModel";
import {TreeOpsModel, type TreePatch} from "../../model/dispatch/TreeOpsModel";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {type FreezeRecord, FreezeModel} from "../../model/record/FreezeModel";
import {WorkerControlService} from "../worker/WorkerControlService";


// 一次重构的入参。
export interface RestructureRunOptions {
  apply?: boolean;
  by?: string;
  reason?: string;
  input?: RestructureInput;
}


// 冻结阶段的结果。
export interface FreezeOutcome extends FreezeRecord {
  // 冻结前仍在运行、已退回队列的进程。
  stopped: WorkerRecord[];
  // 等待进程退出是否超时（超时只记录，不阻断重构）。
  wait_timeout: boolean;
}


// 一次重构的核对结果。
export interface RestructureVerification {
  // 冻结期间是否出现新的工作进程或新的认领。
  violations: string[];
  // 已收尾的行在重构后状态是否保持不变。
  settled_preserved: boolean;
  // 未完工根是否只剩一个（0 个也算通过）。
  single_root: boolean;
  // 界面暂停开关是否被本次操作动过；只可能是 `off` 或 `pre-existing`。
  pause_switch: "off" | "pre-existing";
}


// 写入记录的一行记录。
export interface RestructureRecord {
  at: string;
  by: string;
  reason: string;
  root: string;
  dry: false;
  freeze: {
    at: string;
    expires_at: string;
    released_at: string;
    workers: Array<{ id: string; pid: number; dispatch: string; status: string }>;
    requeued: string[];
    wait_timeout: boolean;
  };
  pause_switch: "off" | "pre-existing";
  before: RowSnapshot[];
  after: RowSnapshot[];
  roots_before: string[];
  roots_after: string[];
  exempt_before: string[];
  exempt_after: string[];
  corrections: RestructurePlan["corrections"];
  superseded: RestructurePlan["superseded"];
  rehangs: RestructurePlan["rehangs"];
  memberships: RestructurePlan["memberships"];
  merge: RestructurePlan["merge"];
  created_group: string;
  warnings: string[];
  verification: RestructureVerification;
  record_path: string;
}


// 一次执行的结果。
export interface RestructureRunResult {
  ok: boolean;
  dry: boolean;
  plan: RestructurePlan;
  freeze?: FreezeOutcome;
  verification?: RestructureVerification;
  record?: RestructureRecord;
  recordPath: string;
  // 失败原因；成功时为空串。
  error: string;
}


// 落盘结果。`after` 是写完之后重读的结构，供记录与核对使用。
export interface ApplyResult {
  ok: boolean;
  error?: string;
  changed: number;
  // 新建的组号；未新建时为空串。
  createdGroup: string;
  // 落盘后的实际结构，供记录使用。
  after: RowSnapshot[];
  rootsAfter: string[];
  exemptAfter: string[];
}

export class TreeRestructureService {
  private static instance: TreeRestructureService | null = null;

  static of(): TreeRestructureService {
    return (TreeRestructureService.instance ??= new TreeRestructureService());
  }

  // 等这一批 pid 消失，最多等 `timeoutMs`。返回是否超时。
  private waitGone(pids: readonly number[], timeoutMs: number): boolean {
    const live = pids.filter((p) => Number.isInteger(p) && p > 0);
    if (live.length === 0) return false;
    const deadline = Date.now() + timeoutMs;
    for (; ;) {
      const still = live.filter((pid) => ProcessStore.of().pidAlive(pid));
      if (still.length === 0) return false;
      if (Date.now() >= deadline) return true;
      SleepUtils.of().sleepSync(50);
    }
  }

  /**
   * 冻结全部运行中的工作进程。
   *
   * 先写标记再停进程。停进程用 `requeue`：这不是失败，重构结束后这些派单按原队列继续；
   * 直接结束会将正在做的工作记成失败，并触发退避重派。
   */
  freezeWorkers(root: string, by: string, reason: string): FreezeOutcome {
    const at = new Date().toISOString();
    const live = WorkersModel.of().listWorkers(root).filter(
      (w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting,
    );
    const rec = FreezeModel.of().writeFreeze(root, {
      at,
      by,
      reason,
      workers: live.map((w) => ({id: w.id, pid: w.pid, dispatch: String(w.dispatch ?? ""), status: String(w.status)})),
      requeued: [],
    });
    LedgerModel.of().recordEvent(root, "restructure_freeze", {
      at,
      workers: rec.workers.length,
      reason,
    });

    const byDispatch = new Map(DispatchReadsModel.of().readDispatches(root).map((d) => [String(d.id), d] as const));
    const requeued: string[] = [];
    for (const w of live) {
      const d = w.dispatch ? byDispatch.get(String(w.dispatch)) : undefined;
      /*
       * 已上报、等裁决的进程只结束、不改派单：这条派单已完成，退回重派会让同一件事再做一遍，
       * 还会丢掉上报证据。派单停在 reported/review，交给裁决或本次的更正清单。
       */
      if (d && (d.status === DISPATCH_STATUS.reported || d.status === DISPATCH_STATUS.review)) {
        ProcessStore.of().signal(w.pid, "SIGTERM");
        const cur = WorkersModel.of().loadWorker(root, w.id);
        if (cur) {
          WorkersModel.of().saveWorker(root, {
            ...cur,
            status: WORKER_STATUS.exited,
            exit_code: cur.exit_code ?? 0,
            stop_reason: "任务树重构：临时冻结（等裁决，保留派单状态）",
          });
        }
        continue;
      }
      WorkerControlService.of().stopWorker(root, w.id, {requeue: true, reason: "任务树重构：临时冻结"});
      if (w.dispatch) requeued.push(String(w.dispatch));
    }
    const withRequeued = FreezeModel.of().writeFreeze(root, {...rec, requeued});
    const waitTimeout = TreeRestructureService.of().waitGone(
      live.map((w) => w.pid),
      5000,
    );
    return {...withRequeued, stopped: live, wait_timeout: waitTimeout};
  }

  // 解冻：删除标记。记录已在调用前写完。
  releaseFreeze(root: string, by: string, rec: FreezeRecord): void {
    FreezeModel.of().clearFreeze(root);
    LedgerModel.of().recordEvent(root, "restructure_release", {
      at: rec.at,
      by,
      workers: rec.workers.length,
    });
  }

  // 冻结期间出现的新进程 / 新认领。
  detectViolations(root: string, frozen: FreezeRecord): string[] {
    const out: string[] = [];
    const frozenIds = new Set(frozen.workers.map((w) => w.id));
    for (const w of WorkersModel.of().listWorkers(root)) {
      if (w.status !== WORKER_STATUS.running && w.status !== WORKER_STATUS.starting) continue;
      if (!frozenIds.has(w.id)) out.push(`冻结期间出现新工作进程 ${w.id}（派单 ${String(w.dispatch ?? "")}）`);
    }
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      if (d.status !== DISPATCH_STATUS.claimed) continue;
      const claimedAt = String(d.claimed_at ?? "");
      if (claimedAt && claimedAt >= frozen.at) {
        out.push(`冻结期间出现新认领 ${String(d.id)}（claimed_at ${claimedAt}）`);
      }
    }
    return out;
  }

  // 已收尾的行状态是否保持不变。
  private settledPreserved(before: readonly RowSnapshot[], after: readonly RowSnapshot[]): boolean {
    const was = new Map(before.map((r) => [r.id, r.status] as const));
    for (const r of after) {
      const prev = was.get(r.id);
      if (!prev) continue;
      const settled = prev === DISPATCH_STATUS.done || prev === DISPATCH_STATUS.canceled;
      if (settled && r.status !== prev) return false;
    }
    return true;
  }

  private recordPathOf(root: string): string {
    return ledgerLoc.restructure(root);
  }

  /**
   * 落盘执行一份已通过校验的计划。
   *
   * 写入前重新读盘：目标行不在了就跳过；已收尾的行不再改状态（防止冻结期间又有人结束这条派单）。
   * 只改结构字段与说明，正文、编号、验收判据、产出证据一律不动。
   */
  applyRestructure(root: string, plan: RestructurePlan): ApplyResult {
    if (!plan.ok) return {
      ok: false,
      error: "计划未通过校验",
      changed: 0,
      createdGroup: "",
      after: [],
      rootsAfter: [],
      exemptAfter: []
    };

    let createdGroup = "";
    if (plan.merge?.mode === "create") {
      const made = GroupsModel.of().issueGroupNo(root, {title: plan.merge.title, created_by: "restructure"});
      if (!made.ok) {
        return {
          ok: false,
          error: `建组失败：${made.error}`,
          changed: 0,
          createdGroup: "",
          after: [],
          rootsAfter: [],
          exemptAfter: []
        };
      }
      createdGroup = made.group.id;
    }
    const mapGroup = (v: unknown): string => (String(v) === TreeRestructureRules.NEW_GROUP_ID ? createdGroup : String(v));

    const rows = DispatchReadsModel.of().readDispatches(root);
    const byId = new Map(rows.map((d) => [String(d.id), d] as const));
    const patches = new Map<string, TreePatch>();
    for (const {id, patch} of plan.patches) {
      const cur = byId.get(id);
      if (!cur) continue;
      const set: Record<string, unknown> = {};
      let applied = false;

      if (patch.status !== undefined && !DispatchStatusModel.of().isSettled(String(cur.status ?? ""))) {
        set.status = String(patch.status);
        for (const k of ["done_at", "by", "note"] as const) {
          if (patch[k] !== undefined) set[k] = patch[k];
        }
        applied = true;
      }
      if (patch.parent !== undefined) {
        set.parent = String(patch.parent);
        set.parent_reason = String(patch.parent_reason ?? "");
        applied = true;
      }
      // `after` 以键存在为准写入，值为 `undefined` 表示删除：改挂要同时覆盖遗留前置，不能只写 `parent`。
      if (Object.prototype.hasOwnProperty.call(patch, "after")) {
        set.after = patch.after;
        applied = true;
      }
      if (patch.group !== undefined) {
        const gid = mapGroup(patch.group);
        set.group = gid ? gid : undefined;
        applied = true;
      }
      if (!applied) continue;
      /*
       * 状态改动带上“已收尾不动”：判定与写入不在同一把锁里，
       * 读完之后仍可能有人结束该派单。
       */
      patches.set(id, {set, skipIfSettled: patch.status !== undefined});
    }

    const touched = TreeOpsModel.of().patchTree(root, patches);
    for (const d of touched) TasksModel.of().syncTaskForDispatch(root, d);

    const after = DispatchReadsModel.of().readDispatches(root);
    const groups = GroupsModel.of().readGroups(root);
    const idx = GroupsModel.of().groupIndexOf(after, groups);
    const roots = TreeRestructureRules.of().rootsOf(after, groups);
    return {
      ok: true,
      changed: touched.length,
      createdGroup,
      after: TreeRestructureRules.of().snapshotOf(after, idx),
      rootsAfter: roots.roots,
      exemptAfter: roots.exempt,
    };
  }

  /**
   * 执行一次任务树重构。
   *
   * @param opts.apply 默认只输出计划（不冻结、不写盘）；传 true 才走完整的冻结到放行。
   */
  // 核对：冻结期有无新进程/新认领、已收尾的行是否保持、未完工根是否只剩一个。
  private verificationOf(
    root: string,
    frozen: ReturnType<TreeRestructureService["freezeWorkers"]>,
    before: RowSnapshot[],
    after: RowSnapshot[],
    rootsAfter: string[],
  ): RestructureVerification {
    const violations = TreeRestructureService.of().detectViolations(root, frozen);
    const pause = PauseModel.of().readPause(root);
    return {
      violations,
      settled_preserved: TreeRestructureService.of().settledPreserved(before, after),
      single_root: rootsAfter.length <= 1,
      pause_switch: pause ? "pre-existing" : "off",
    };
  }

  // 一行记录：冻结时段、前后快照、更正/改挂/并入清单与核对结果。
  private recordOf(a: {
    root: string;
    by: string;
    reason: string;
    recordPath: string;
    releasedAt: string;
    frozen: ReturnType<TreeRestructureService["freezeWorkers"]>;
    plan: RestructurePlan;
    applied: ReturnType<TreeRestructureService["applyRestructure"]>;
    verification: RestructureVerification;
    merge: RestructureRecord["merge"];
    memberships: RestructureRecord["memberships"];
  }): RestructureRecord {
    const {frozen, plan, applied} = a;
    return {
      at: frozen.at,
      by: a.by,
      reason: a.reason,
      root: a.root,
      dry: false,
      freeze: {
        at: frozen.at,
        expires_at: frozen.expires_at,
        released_at: a.releasedAt,
        workers: frozen.workers,
        requeued: frozen.requeued,
        wait_timeout: frozen.wait_timeout,
      },
      pause_switch: a.verification.pause_switch,
      before: plan.before,
      after: applied.after,
      roots_before: plan.rootsBefore,
      roots_after: applied.rootsAfter,
      exempt_before: plan.exemptBefore,
      exempt_after: applied.exemptAfter,
      corrections: plan.corrections,
      superseded: plan.superseded,
      rehangs: plan.rehangs,
      memberships: a.memberships,
      merge: a.merge,
      created_group: applied.createdGroup,
      warnings: plan.warnings,
      verification: a.verification,
      record_path: a.recordPath,
    };
  }

  // 冻结之后的四步：复核规划 → 落盘 → 核对 → 写记录；调用方负责在 finally 里解冻。
  private applyFrozen(
    root: string,
    by: string,
    reason: string,
    recordPath: string,
    input: RestructureInput,
    frozen: ReturnType<TreeRestructureService["freezeWorkers"]>,
  ): RestructureRunResult {
    // 进程终止后记录会从 claimed 退回 open，按最新状态重新规划一次。
    const plan = TreeRestructureRules.of().plan(root, input);
    if (!plan.ok) {
      return {ok: false, dry: false, plan, freeze: frozen, recordPath, error: "冻结后复核未通过"};
    }
    const applied = TreeRestructureService.of().applyRestructure(root, plan);
    if (!applied.ok) {
      return {ok: false, dry: false, plan, freeze: frozen, recordPath, error: applied.error ?? "落盘失败"};
    }

    const verification = TreeRestructureService.of().verificationOf(root, frozen, plan.before, applied.after, applied.rootsAfter);
    // 创建了新组时，将记录里的占位号换成真实组号。
    const merge =
      plan.merge && applied.createdGroup
        ? {...plan.merge, mode: "create" as const, group: applied.createdGroup}
        : plan.merge;
    const memberships = merge
      ? [...plan.memberships, ...merge.members.map((id) => ({id, group: merge.group, why: merge.why}))]
      : plan.memberships;

    const record = TreeRestructureService.of().recordOf({
      root, by, reason, recordPath,
      releasedAt: new Date().toISOString(),
      frozen, plan, applied, verification, merge, memberships,
    });
    JsonFileUtils.of().appendJsonl(recordPath, record);
    LedgerModel.of().recordEvent(root, "restructure_done", {
      changed: applied.changed,
      roots: applied.rootsAfter.length,
      corrections: plan.corrections.length,
      rehangs: plan.rehangs.length,
      violations: verification.violations.length,
      record: recordPath,
    });

    const ok =
      verification.violations.length === 0 &&
      verification.settled_preserved &&
      verification.single_root;
    return {
      ok,
      dry: false,
      plan,
      freeze: frozen,
      verification,
      record,
      recordPath,
      error: ok ? "" : "核对未通过，详见记录"
    };
  }

  runRestructure(root: string, opts: RestructureRunOptions = {}): RestructureRunResult {
    const by = String(opts.by ?? "supervisor");
    const reason = String(opts.reason ?? "任务树重构").trim() || "任务树重构";
    const input = opts.input ?? {};
    const recordPath = TreeRestructureService.of().recordPathOf(root);

    // 先规划：未通过则不冻结，避免“已冻结却无法执行任何操作”。
    const plan = TreeRestructureRules.of().plan(root, input);
    if (!plan.ok) {
      return {ok: false, dry: opts.apply !== true, plan, recordPath, error: "计划未通过校验"};
    }
    if (opts.apply !== true) {
      return {ok: true, dry: true, plan, recordPath, error: ""};
    }

    const frozen = TreeRestructureService.of().freezeWorkers(root, by, reason);
    try {
      return TreeRestructureService.of().applyFrozen(root, by, reason, recordPath, input, frozen);
    } finally {
      // 无论核对结果如何均要解冻：将系统留在冻结态比一次失败的重构更糟。
      TreeRestructureService.of().releaseFreeze(root, by, frozen);
    }
  }

  // 当前是否处于重构冻结期（供调度阶段读取）。
  restructureFrozen(root: string): boolean {
    return FreezeModel.of().isFrozen(root);
  }
}
