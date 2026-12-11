import {Dispatch, DispatchReadsModel, DispatchForest, TreeEdgeCheck} from "../record/DispatchReadsModel";
import {statSync} from "node:fs";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {DISPATCH_STATUS, type DispatchStatus} from "../record/DispatchStatusModel";
import {inbox} from "../record/PathLayoutModel";
import {PrerequisitesRules} from "../rules/PrerequisitesRules";
import {TasksModel} from "../record/TasksModel";

export class DispatchTreeRules {
  private static instance: DispatchTreeRules | null = null;

  static of(): DispatchTreeRules {
    return (DispatchTreeRules.instance ??= new DispatchTreeRules());
  }

  // 队列顺序：派单启动的先后。
  compareQueueOrder(a: Dispatch, b: Dispatch, ia = 0, ib = 0): number {
    const pa = Date.parse(String(a.promoted_at ?? "")) || 0;
    const pb = Date.parse(String(b.promoted_at ?? "")) || 0;
    const fa = Date.parse(String(a.front_at ?? "")) || 0;
    const fb = Date.parse(String(b.front_at ?? "")) || 0;
    const ya = this.yieldRankOf(a);
    const yb = this.yieldRankOf(b);
    // yieldRankOf 将字段缺失视为 MAX_SAFE_INTEGER，本处据此判断是否存在恢复序号。
    const hasRankA = ya < Number.MAX_SAFE_INTEGER;
    const hasRankB = yb < Number.MAX_SAFE_INTEGER;
    /*
     * 四档，语义各不相同：4 = 立即执行（promoted_at，会腾出槽位并抢占）；
     * 3 = 让位恢复（yield_rank 在、yielded_at 已清，仅次于置顶）；2 = 插队到队首
     * （front_at，只调顺序）；1 = 建立派单时自带立即语义（urgent，仍只是排队）；0 = 普通 FIFO。
     */
    const ra = pa > 0 ? 4 : hasRankA && !a.yielded_at ? 3 : fa > 0 ? 2 : a.urgent ? 1 : 0;
    const rb = pb > 0 ? 4 : hasRankB && !b.yielded_at ? 3 : fb > 0 ? 2 : b.urgent ? 1 : 0;
    if (ra !== rb) return rb - ra;
    // 恢复档内部只按让位前的先后排序，不再参考置顶/插队时间（恢复的派单不应带这些字段，若有也以序号为准）。
    if (ra === 3) return ya - yb;
    if (pa !== pb) return pb - pa;
    if (fa !== fb) return fb - fa;
    if (ya !== yb) return ya - yb;
    return ia - ib;
  }

  /** 按 {@link compareQueueOrder} 排好的 open 派单。 */
  openQueue(root: string): Dispatch[] {
    return DispatchReadsModel.of().readDispatches(root)
      .map((d, i) => ({d, i}))
      .filter((x) => x.d.status === DISPATCH_STATUS.open)
      .sort((x, y) => DispatchTreeRules.of().compareQueueOrder(x.d, y.d, x.i, y.i))
      .map((x) => x.d);
  }

  dispatchForest(rows: Dispatch[]): DispatchForest {
    const known = new Set(rows.map((r) => String(r.id)));
    const children: Record<string, string[]> = {};
    const parentEdge = new Map<string, string>();
    const roots: string[] = [];
    const orphans: string[] = [];

    for (const r of rows) {
      const id = String(r.id ?? "");
      if (!id) continue;
      const p = PrerequisitesRules.of().parentOf(r);
      if (!p) {
        roots.push(id);
        continue;
      }
      if (!known.has(p)) {
        orphans.push(id);
        roots.push(id);
        continue;
      }
      parentEdge.set(id, p);
      (children[p] ??= []).push(id);
    }

    /*
     * 成环检测：每个节点最多一个父节点，因此从任意节点向上追溯，要么到达根，要么回到已经过的节点。
     * 已遍历的节点标记为已处理，整体 O(n)；调度每拍均要执行，不能是平方级。
     */
    const seen = new Set<string>();
    const cycles: string[][] = [];
    for (const start of parentEdge.keys()) {
      if (seen.has(start)) continue;
      const path: string[] = [];
      const at = new Map<string, number>();
      let cur: string | undefined = start;
      while (cur && !seen.has(cur)) {
        const idx = at.get(cur);
        if (idx !== undefined) {
          cycles.push(path.slice(idx));
          break;
        }
        at.set(cur, path.length);
        path.push(cur);
        cur = parentEdge.get(cur);
      }
      for (const n of path) seen.add(n);
    }

    const inCycle = new Set(cycles.flat());
    const depth: Record<string, number> = {};
    const queue = roots.filter((id) => !inCycle.has(id));
    for (const id of queue) depth[id] = 0;
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i] as string;
      for (const c of children[id] ?? []) {
        if (inCycle.has(c) || depth[c] !== undefined) continue;
        depth[c] = (depth[id] ?? 0) + 1;
        queue.push(c);
      }
    }
    // 挂在环下的节点无法到达根，标记为 -1：此类节点在树中无位置，需人工处理该环。
    for (const id of parentEdge.keys()) if (depth[id] === undefined) depth[id] = -1;

    return {roots, children, depth, cycles, orphans};
  }

  // 一棵子树里 `id` 的所有后代（不含自己），按层序、同层按记录顺序。
  descendantsOf(rows: Dispatch[], id: string): string[] {
    const f = DispatchTreeRules.of().dispatchForest(rows);
    const seen = new Set<string>();
    const out: string[] = [];
    const queue = [...(f.children[String(id)] ?? [])];
    for (let i = 0; i < queue.length; i++) {
      const n = queue[i] as string;
      if (seen.has(n) || n === String(id)) continue;
      seen.add(n);
      out.push(n);
      for (const c of f.children[n] ?? []) queue.push(c);
    }
    return out;
  }

  // 建立派单前校验一条树边：父节点必须存在、未结束、不成环，且理由必填。
  checkTreeEdge(rows: Dispatch[], parentId: string, reason: string, childId = ""): TreeEdgeCheck {
    const p = String(parentId ?? "").trim();
    if (!p) return {ok: true, code: "", reason: ""};
    if (childId && p === childId) {
      return {ok: false, code: "self_parent", reason: `父节点不能是本派单（${p}）`};
    }
    if (!String(reason ?? "").trim()) {
      return {
        ok: false,
        code: "missing_reason",
        reason: "已指定父节点但未说明原因：请写明为何必须先完成父节点，否则无法建立依赖",
      };
    }
    const byId = new Map(rows.map((r) => [String(r.id), r] as const));
    const parent = byId.get(p);
    if (!parent) {
      return {
        ok: false,
        code: "missing_parent",
        reason: `父节点“${p}”在记录中不存在：先建立父节点，或核对编号后重发`,
      };
    }
    if (parent.status === DISPATCH_STATUS.canceled) {
      return {
        ok: false,
        code: "closed_parent",
        reason: `父节点 ${p} 已关闭，不会再有产出：本派单不挂父节点重发，或改挂仍会产出的前置`,
      };
    }
    if (parent.status === DISPATCH_STATUS.failed && String((parent as {
      retry_verdict?: string
    }).retry_verdict ?? "") === "give_up") {
      return {
        ok: false,
        code: "dead_parent",
        reason:
          `父节点 ${p} 已判定失败且不再重试（${String(parent.note ?? "").slice(0, 60) || "无备注"}）：` +
          `挂上后将永久等待；要么先执行 capitalist retry ${p} 使其可重新派发，要么本派单不挂父节点`,
      };
    }
    // 上溯：父节点已处于环中，或者（改挂时）绕回本派单，均是成环。
    const walked = new Set<string>();
    let cur: string | undefined = p;
    while (cur) {
      if (childId && cur === childId) {
        return {ok: false, code: "cycle", reason: `成环：父节点 ${p} 的上溯链回到本派单（${childId}）`};
      }
      if (walked.has(cur)) {
        return {
          ok: false,
          code: "cycle",
          reason: `成环：父节点 ${p} 的上溯链在 ${cur} 处重复（${[...walked].join("、")}），同一链上无任何派单能启动`,
        };
      }
      walked.add(cur);
      const row = byId.get(cur);
      cur = row ? PrerequisitesRules.of().parentOf(row) || undefined : undefined;
    }
    return {ok: true, code: "", reason: ""};
  }

  /**
   * 队列中第一个状态为 `open` 且未暂停的派单。无则返回 undefined。
   *
   * 暂停的派单不参与领取：外部会话通过 `capitalist next` 领单时，即使绕过监工调度也需检查该标记。
   */
  firstOpenDispatch(root: string): Dispatch | undefined {
    return DispatchReadsModel.of().readDispatches(root).find((d) => d.status === DISPATCH_STATUS.open && !DispatchReadsModel.of().dispatchPaused(d));
  }


  // 恢复顺序；缺少 `yield_rank`（或格式错误）时排在所有带序号的派单之后。
  private yieldRankOf(d: Dispatch): number {
    const n = Number(d.yield_rank);
    return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
  }
}
