/** 归档编排：应移走的对象、组是否随之归档、搬移前先折叠哪条 lane。
 *  搬移本身是 `model/record/archive` 的单项动作；本模块负责串接顺序，并在记录锁内一并处理组——组是整份覆盖写且不自带锁，
 *  若放到锁外执行，并发建组时将丢失新组写回的内容。 */

import {type Group, GroupsModel} from "../../model/record/GroupsModel";
import {IdFormatUtils} from "../../kernel/util/IdFormatUtils";
import {IdMapModel} from "../../model/record/IdMapModel";
import {DISPATCH_STATUS, DispatchStatusModel} from "../../model/record/DispatchStatusModel";
import {DispatchActorModel} from "../../model/record/DispatchActorModel";
import {LaneUtils} from "../../kernel/util/LaneUtils";
import {WORKER_STATUS, WorkersModel, WorkerRecord} from "../../model/record/WorkersModel";
import {PrerequisitesRules} from "../../model/rules/GroupGraphRules";
import {DispatchReadsModel, Dispatch} from "../../model/record/DispatchReadsModel";


import {type ArchiveScope, ArchiveModel} from "../../model/record/ArchiveModel";


import {FoldRetention} from "./FoldRetention";
import {FoldService} from "./FoldService";

export class ArchiveService {
  private static instance: ArchiveService | null = null;

  static of(): ArchiveService {
    return (ArchiveService.instance ??= new ArchiveService());
  }

  /**
   * 组随成员归档：成员全部归档移出后，组在树上不再有任何内容，保留仅在 `tree group ls` 中显示一行 0/0，并使建组取号继续跳过该组。
   * 硬约束是记录中仍有派单关联该组时不可归档——组记录一经移除，这些派单的 `parent` 指向不存在的节点，成为永久等待的孤立记录；
   * “等整组完成”不等于组已完成，此时保留组记录，待下游收尾后下次归档时再清理。
   * 判据用“曾有成员”而不是“本轮原有成员”：成员与下游常分两轮清空，第二轮时成员早已不在记录里。
   * 只归档用过的组：`tree group new` 之后尚未 `add` 的空组是合法中间态。
   */
  private archiveOrphanGroups(
    root: string,
    dir: string,
    before: readonly Dispatch[],
    after: readonly Dispatch[],
  ): Group[] {
    const groups = GroupsModel.of().readGroups(root);
    if (groups.length === 0) return [];
    const beforeIdx = GroupsModel.of().groupIndexOf(before, groups);
    const afterIdx = GroupsModel.of().groupIndexOf(after, groups);
    const stillAttached = new Set(
      after.map((d) => IdFormatUtils.of().normalizeGroupId(PrerequisitesRules.of().parentOf(d))).filter((gid) => gid !== ""),
    );
    const gone: Group[] = [];
    const kept: Group[] = [];
    let dirty = false;
    for (const g of groups) {
      const hadMembers = (beforeIdx.members.get(g.id) ?? []).length > 0 || g.had_members === true;
      const hasMembers = (afterIdx.members.get(g.id) ?? []).length > 0;
      const attached = stillAttached.has(g.id);
      if (hadMembers && !hasMembers && !attached) {
        gone.push(g);
        continue;
      }
      // 成员已被搬走却因下游仍在而保留：记下“用过”，下一轮下游清空时才能收尾。
      if (hadMembers && !hasMembers) {
        kept.push({...g, had_members: true});
        dirty = true;
        continue;
      }
      kept.push(g);
    }
    if (gone.length === 0) {
      if (dirty) GroupsModel.of().writeGroups(root, kept);
      return [];
    }
    ArchiveModel.of().writeArchivedGroups(dir, gone);
    GroupsModel.of().writeGroups(root, kept);
    return gone;
  }

  /**
   * 按点名集合归档派单与进程记录。
   *
   * 集合由调用方从会话视图取：会话引用了哪些派单与进程，即移走哪些。这样“清空某一类”
   * 等于“清空界面上那一档显示的任务”，各档之间不会互相覆盖。
   */
  archiveRecords(
    root: string,
    scope: ArchiveScope,
  ): { dir: string; stamp: string; workers: number; dispatches: number } {
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const dir = ArchiveModel.of().archiveDir(root, stamp);
    ArchiveModel.of().ensureArchiveWorkerDir(dir);

    // per-worker 目录整体归档：record/output/brief 一并移出。
    const drop = new Set<string>();
    for (const id of Array.from(scope.workerIds ?? [], String)) {
      if (!id || !WorkersModel.of().isSafeWorkerId(id)) continue;
      if (ArchiveModel.of().moveWorkerDir(root, dir, id)) drop.add(id);
    }
    if (drop.size) ArchiveModel.of().dropWorkerIndexRows(root, drop);

    let dispatches = 0;
    const wanted = new Set(Array.from(scope.dispatchIds ?? [], String));
    if (wanted.size) {
      const movesIn = (d: Dispatch): boolean => wanted.has(String(d.id ?? ""));
      try {
        const taken = ArchiveModel.of().takeDispatchRows(root, dir, movesIn, (before, keep) => {
          // 成员刚被移出的组随之归档；仍有下游关联的组保留，避免下游失去父节点。
          ArchiveService.of().archiveOrphanGroups(root, dir, before, keep);
        });
        dispatches = taken.moved.length;
      } catch {
        // 记录读取失败时保留原样。
      }
    }

    return {dir, stamp, workers: drop.size, dispatches};
  }

  /**
   * 按状态档归档，供“全部”档与旧调用方使用。
   *
   * 分档规则仍由 `dispatchState` 与操作人决定；界面上的分档清空经由
   * {@link archiveRecords}，两者共用同一套搬移实现。
   */
  archiveFinished(
    root: string,
    bucket: "all" | "done" | "bad" | "run" | "queue" = "all",
  ): { dir: string; workers: number; dispatches: number } {
    const rows0 = DispatchReadsModel.of().readDispatches(root);
    const ALIVE: ReadonlySet<string> = new Set([
      WORKER_STATUS.running,
      WORKER_STATUS.starting,
      DISPATCH_STATUS.claimed,
    ]);
    const BAD = new Set(["failed", "orphan", "missing", "gone"]);

    /*
     * 分档与界面使用同一套规则。
     *
     * 用户取消的派单归入“已取消”类。只按操作人判：`note` 包含用户填写的理由，
     * 按固定文案匹配将遗漏此类派单。
     */
    const canceledDispatch = new Set(
      rows0
        .filter((d) => DispatchActorModel.of().isUserCanceled(d))
        .map((d) => d.id),
    );
    const failedDispatch = new Set(
      rows0.filter((d) => d.status === DISPATCH_STATUS.failed).map((d) => String(d.id)),
    );

    const workerIds: string[] = [];
    const wantWorker = (w: WorkerRecord): boolean => {
      const s = String(w.status || "");
      const alive = ALIVE.has(s);
      if (bucket === "all") return true;
      if (bucket === "run") return alive;
      // 排队派单无 worker 记录，这一类仅处理派单。
      if (bucket === "queue") return false;
      if (alive) return false;
      const isCanceled = Boolean(w.dispatch) && canceledDispatch.has(String(w.dispatch));
      const onFailedDispatch = Boolean(w.dispatch) && failedDispatch.has(String(w.dispatch));
      const bad = (BAD.has(s) || onFailedDispatch) && !isCanceled;
      if (bucket === "bad") return bad;
      return !bad;
    };
    for (const w of WorkersModel.of().listWorkers(root)) {
      if (!wantWorker(w)) continue;
      const id = String(w.id || "");
      if (id) workerIds.push(id);
    }

    // 清除派单时同样按桶处理：`all` 同时撤出排队与已领取的派单，`queue` 只撤出排队派单。
    const dispatchIds = rows0.filter((d) => ArchiveService.of().movesInBucket(d, bucket)).map((d) => String(d.id ?? ""));

    const r = ArchiveService.of().archiveRecords(root, {workerIds, dispatchIds});
    return {dir: r.dir, workers: r.workers, dispatches: r.dispatches};
  }

  private movesInBucket(d: Dispatch, bucket: "all" | "done" | "bad" | "run" | "queue"): boolean {
    const s = String(d.status);
    if (bucket === "all") return true;
    if (bucket === "queue") return s === DISPATCH_STATUS.open;
    if (bucket === "run") return s === DISPATCH_STATUS.claimed;
    if (DispatchStatusModel.of().isSettled(s)) return bucket === "done";
    if (DispatchStatusModel.of().isFailed(s)) return bucket === "bad";
    return false;
  }

  /**
   * 归档一条 lane：搬走派单前先折叠该 lane 的当前代，整条 lane 清空后摘要随归档进入 L3。
   *
   * 两次折叠的时机均在此处：缺少搬移前那次，摘要将始终缺少最后一段；缺少搬移后那次，
   * 摘要将提前离开 L1。
   */
  archiveScope(
    root: string,
    scope: ArchiveScope,
  ): { dir: string; stamp: string; workers: number; dispatches: number } {
    // 被搬走的派单所在 lane：搬移前先折叠当前代，避免摘要始终缺少最后一段。
    const lanes = new Set<string>();
    for (const id of scope.dispatchIds ?? []) {
      const lane = LaneUtils.laneOfDispatchId(String(id));
      if (lane) lanes.add(lane);
    }
    for (const lane of lanes) new FoldService(root).foldCurrentLane(lane, "dispatch_archived");

    const r = ArchiveService.of().archiveRecords(root, scope);

    // 整条 lane 的派单均搬走后才将摘要搬入 L3：仍有派单留在记录里的 lane 仍将换代。
    const left = DispatchReadsModel.of().readDispatches(root);
    for (const lane of lanes) {
      if (left.some((d) => LaneUtils.laneOfDispatchId(String(d.id ?? "")) === lane)) continue;
      FoldRetention.of().archiveHistory(root, lane, r.stamp);
    }
    return r;
  }
}
