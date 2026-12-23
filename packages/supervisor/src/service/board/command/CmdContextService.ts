/** 命令提示词用的上下文行：任务编号表、可追加的派单、进程摘要与已结束派单。 */

import {LaneStateService} from "../../judge/LaneStateService";
import {AttachmentsRules} from "../../../model/rules/AttachmentsRules";
import {IdFormatUtils} from "../../../kernel/util/IdFormatUtils";
import {WORKER_STATUS, WorkersModel} from "../../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {DISPATCH_STATUS} from "../../../model/record/DispatchStatusModel";
import {TASK_STATE, TasksModel} from "../../../model/record/TasksModel";
import {IdMapModel} from "../../../model/record/IdMapModel";
import {GroupsModel} from "../../../model/record/GroupsModel";
import {GroupGraphRules} from "../../../model/rules/GroupGraphRules";
import {AmendTargetRules} from "../../../model/rules/AmendTargetRules";
import {NodeRefRules} from "../../../model/rules/NodeRefRules";
import {SessionLaneService} from "../../judge/SessionLaneService";
import {ThreadNoService} from "../../usage/ThreadNoService";
import {WorkerLogService} from "../../worker/WorkerLogService";
import {ThreadSummary, MessageSnapshotService} from "../message/MessageSnapshotService";
import {TailUtils} from "../../../kernel/util/TailUtils";

export class CmdContextService {
  private static instance: CmdContextService | null = null;

  static of(): CmdContextService {
    return (CmdContextService.instance ??= new CmdContextService());
  }

  /**
   * 命令上下文文本：将会话、运行时、结算情况汇总为供监工阅读的短段落。
   *
   * 只读取磁盘与拼接字符串，不做写入，供命令层与对话轮次共用。
   */
  forestNoOf(root: string): (id: string) => string {
    const byDispatch = ThreadNoService.of().dispatchNoTable(root);
    return (id) => byDispatch.get(String(id)) ?? "";
  }

  taskNoLines(root: string, threads: readonly ThreadSummary[], limit = 24): string[] {
    const rank = (s: string): number =>
      s === WORKER_STATUS.running || s === WORKER_STATUS.starting
        ? 0
        : s === "queued"
          ? 1
          : s === WORKER_STATUS.failed
            ? 2
            : 3;
    const picked = threads
      .filter((t) => t.no)
      .sort((a, b) => rank(a.status) - rank(b.status) || Number(a.no) - Number(b.no))
      .slice(0, limit);
    const lines = picked.map((t) => {
      const who = t.worker ? "执行中" : "排队中";
      const title = t.title ? ` - ${t.title}` : "";
      return `  ${IdFormatUtils.of().taskNoLabel(Number(t.no))} [${t.shard || "不分片"}] ${t.status}${title} - ${who}${CmdContextService.of().waitMarkOf(t)}`;
    });
    if (lines.length === 0 && GroupsModel.of().readGroups(root).length === 0) return [];
    return [
      "",
      "【任务编号表】用户给出的#号即表中的编号，回答时直接引用，不要自行编号：",
      "  本表只给当前态与直接等待标记；完整父子、前后依赖、分组与阻塞链用 `capitalist tree [--all]` 查看，协调派单前先核对。",
      ...lines,
      ...CmdContextService.of().groupNoLines(root),
    ];
  }

  // 任务行尾的等待标记：只渲染已换算成展示编号的阻塞字段。具名前置给任务号，组卡点给 #G 标签，
  // 屏障无具名卡点，只给未终态任务计数；非组 stuck_on 可能是内部派单引用，不在此行渲染，完整依赖边走 capitalist tree。
  private waitMarkOf(t: ThreadSummary): string {
    if (t.stuck_on_no) return ` - 等待 #${t.stuck_on_no}`;
    if (t.stuck_on && /^#G/i.test(t.stuck_on)) return ` - 等待 ${t.stuck_on}`;
    const barrier = t.stuck_barrier;
    if (barrier && barrier.alive > 0) return ` - 等待屏障（${barrier.alive} 个任务未终态）`;
    return "";
  }

  /**
   * 批量追加的候选表：全部任务一行一条，按任务号升序，不截断、不按状态重排。
   *
   * 与【任务编号表】分开：任务编号表限 24 行、按状态优先级排序，只服务对话展示；
   * 范围表述若基于任务编号表枚举，会漏掉截断以外的派单，将“看到的”视为“全部”。
   * 本表给出分类标签（分片名）与进行中 / 已结束，监工按本表筛出编号清单并在 `WHY` 里写依据。
   */
  amendCandidateLines(root: string): string[] {
    const cands = AmendTargetRules.of().amendCandidatesOf(DispatchReadsModel.of().readDispatches(root));
    if (cands.length === 0) return [];
    const lines = cands.map((c) => {
      const state = c.liveIds.length > 0 ? `进行中（${c.status}）` : `已结束（${c.settledStatus}）`;
      const multi = c.liveIds.length > 1 ? `（${c.liveIds.length} 张进行中，点名会被判为歧义）` : "";
      const label = c.label ? ` [${c.label}]` : "";
      return `  ${AmendTargetRules.of().noLabel(c.no)}${label} ${state}${c.title ? ` ${c.title}` : ""}${multi}`;
    });
    return [
      "",
      "【追加候选表】按任务号升序，全量不截断；按编号追加既有派单时，TARGETS 只能从本表取号：",
      "  格式：#号 [分类标签] 状态 标题。分类标签是派单时写的分类词（如 [设计单]），按分类标签筛选范围时以分类词为准；",
      "  未带分类的派单不显示该段。本表只用于取号，表里的号是任务号，直接写 `#号`。",
      ...lines,
    ];
  }

  /**
   * 分组行。无组时不输出任何内容，避免给模型一个空标题引发猜测。
   *
   * 组号必须出现在本表里：模型只认本表列出的号，看不到 `#G1` 就不会写 `PARENT: #G1`，
   * 分组功能将无法使用。
   */
  groupNoLines(root: string, limit = 12): string[] {
    const groups = GroupsModel.of().readGroups(root);
    if (groups.length === 0) return [];
    const rows = DispatchReadsModel.of().readDispatches(root);
    const idx = GroupsModel.of().groupIndexOf(rows, groups);
    const lines = groups
      .slice(-limit)
      .map((g) => {
        const st = GroupGraphRules.of().groupStatusOf(g.id, rows, idx);
        const done = st?.done ?? 0;
        const total = st?.total ?? 0;
        const state = st ? GroupGraphRules.of().groupStateWord(st.state) : "";
        const broken = st?.brokenAt ? ` - 断链 ${st.brokenAt}` : "";
        return `  ${IdFormatUtils.of().groupNoLabel(g.id)} [组] ${g.title} ${done}/${total} 完成 - ${state}${broken}`;
      });
    return [
      "",
      "  以 [组] 开头的是分组：组内并行、整组完成才放行挂在组上的派单。",
      "  加入组写 `GROUP: #G号`，新建组写 `GROUP: new <组标题>`，挂组写 `PARENT: #G号`（仍须填写 PARENT_REASON）。",
      ...lines,
    ];
  }

  workerRuntimeLines(root: string, max = 5): string[] {
    const live = WorkersModel.of().listWorkers(root).filter((w) => w.status === WORKER_STATUS.running || w.status === WORKER_STATUS.starting);
    if (live.length === 0) return [];
    const disps = DispatchReadsModel.of().readDispatches(root);
    const rows: string[] = [];
    for (const w of live.slice(0, max)) {
      const noNum = w.dispatch ? TasksModel.of().taskNoOfDispatchId(String(w.dispatch)) : 0;
      const no = noNum > 0 ? IdFormatUtils.of().taskNoLabel(noNum) : "";
      const laneId = String((w as unknown as { ai_session?: string }).ai_session ?? "");
      const base = SessionLaneService.of().laneBaseOf(root, laneId);
      const st = base ? SessionLaneService.of().readLane(root, base) : null;
      const short = base.replace(/^capitalist-[a-z0-9]+-/, "") || "?";
      const win = st ? LaneStateService.of().laneContextWindow(st, root) : 0;
      const used = st?.ctx_used ?? null;
      const pct = used !== null && win > 0 ? Math.round((used / win) * 100) : null;
      const room = pct === null ? "余量未知" : `余量 ${100 - pct}%`;
      const gen = st && st.gen >= 4 ? ` - 第 ${st.gen + 1} 代` : "";
      const d = w.dispatch ? disps.find((x) => String(x.id) === String(w.dispatch)) : undefined;
      const rawWhat = d ? AttachmentsRules.of().stripAttachments(String(d.action ?? "")).trim() || MessageSnapshotService.of().dispatchTitle(d) : "";
      const what = rawWhat.replace(/\s+/g, " ").trim().slice(0, 40);
      const digest = CmdContextService.of().workerDigest(w);
      const tail = [what, digest].filter(Boolean).join(" - ");
      rows.push(`  ${no ? no : `进程 ${w.id}`} - ${w.id} - ${short}${gen} - ${room}${tail ? ` - ${tail}` : ""}`);
    }
    return [
      "",
      "【运行中的进程】一行一个：编号、会话、余量、本派单任务内容、当前进度。判断“这句话该不该发给对应进程”：",
      "  会话＝是不是同类任务；余量＝是否容纳得下；要做什么＝与当前消息是不是同一件事；做到哪＝还差多少。",
      "  这几样不够判断时不推断：`capitalist workers <进程号>` 查看对应进程的动作时间线，仍不足时读取 `.capitalist/workers/<进程号>.log`。",
      ...rows,
    ];
  }

  workerDigest(w: { log?: string }): string {
    const file = String(w.log ?? "");
    if (!file) return "";
    try {
      const text = TailUtils.of().tailBytes(file, 256_000);
      const parts = WorkerLogService.of().parseWorkerLog(text.split("\n"), {stream: true});
      const edits = new Set<string>();
      const reads = new Set<string>();
      let runs = 0;
      for (const t of parts.tools) {
        const s = String(t).replace(/^▸\s*/, "").replace(/\s+/g, " ").trim();
        if (!s) continue;
        if (/^修改\s/.test(s)) edits.add(s.replace(/^修改\s*/, ""));
        else if (/^读取\s|^搜索\s/.test(s)) reads.add(s.replace(/^(?:读取|搜索)\s*/, ""));
        else runs += 1;
      }
      const out: string[] = [];
      const ed = [...edits];
      if (ed.length) out.push(`已修改 ${ed.slice(0, 2).join("、")}${ed.length > 2 ? ` 等 ${ed.length} 处` : ""}`);
      if (runs) out.push(`已执行 ${runs} 步`);
      if (out.length === 0) out.push(reads.size ? `已查阅 ${reads.size} 处，尚未开始修改` : "刚开始，尚未开始修改");
      return out.join("；").slice(0, 64);
    } catch {
      return "";
    }
  }

  settledLines(root: string, limit = 8): string[] {
    const all = TasksModel.of().readTasks(root)
      .filter((t) => String(t.detail ?? "").trim() || String(t.note ?? "").trim())
      .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")))
      .slice(0, limit);
    if (all.length === 0) return [];
    const noTable = ThreadNoService.of().dispatchNoTable(root);
    const word = (s: string): string =>
      s === TASK_STATE.accepted
        ? "已验收"
        : s === DISPATCH_STATUS.canceled
          ? "已取消"
          : s === TASK_STATE.failed
            ? "失败"
            : s === DISPATCH_STATUS.reported || s === TASK_STATE.submitted
              ? "待验收"
              : s === TASK_STATE.pending || s === DISPATCH_STATUS.open
                ? "待执行"
                : s;
    const flat = (s: unknown): string => String(s ?? "").replace(/\s+/g, " ").trim();
    const ask = (s: unknown): string => {
      const t = flat(s);
      const at = t.indexOf("要求");
      return (at > 0 ? t.slice(at) : t).slice(0, 44);
    };
    const verdict = (s: unknown): string =>
      flat(s)
        .replace(/(监工裁决通过|监工裁决|实地核证|核证)[：:]\s*/g, "")
        .slice(0, 48);
    const seen = new Set<string>();
    const rows: string[] = [];
    for (const t of all) {
      const no = t.dispatch ? String(noTable.get(String(t.dispatch)) ?? "") : "";
      const key = no || String(t.id);
      if (seen.has(key)) continue;
      seen.add(key);
      const res = verdict(t.note);
      rows.push(`  ${no ? NodeRefRules.of().label(no) : "-"} ${word(String(t.state ?? ""))} - ${ask(t.detail)}${res ? ` - ${res}` : ""}`);
      if (rows.length >= limit) break;
    }
    return [
      "",
      "【最近派过的派单】按最近更新时间排序。先通读一遍再派：所提事项是否已派过、上一轮完成情况如何、",
      "  是否有尚未完成的任务在等待（重复派单会让两个进程修改同一处，彼此覆盖改动）。",
      ...rows,
      "  新要求若与其中任何一条相反（恢复已撤销的改动、改回旧行为、将两套并存的实现再叠加一层），",
      "  必须在动作行下面单独写一行 `REVOKE: <被作废的那条规则>`，说清作废的是哪一条。",
      "  无 REVOKE 行的派单不许推翻已验收的行为：两条互斥的要求同时存在时，工作进程只能按最新要求执行，",
      "  结果是将刚移除的实现又加回来，形成两套并存。",
    ];
  }
}
