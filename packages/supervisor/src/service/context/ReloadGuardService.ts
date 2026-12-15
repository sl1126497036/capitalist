/** 重载违规检测：只回答“工作进程是否偏离守卫契约”，不回答“后续如何处理”。
 *  负责守卫文件的新鲜度与变更（`policy-seen.json` 的唯一写入）与工作进程偏离痕迹（严重异常事件尾部筛选）；
 *  判定某条派单是否违规属新增功能，当前未实现。边界：只读 `state.json` 与 `events.jsonl` 尾部。 */

import {ClockUtils} from "../../kernel/util/ClockUtils";
import {ReloadPathsModel} from "../../model/context/ReloadPathsModel";
import {statSync} from "node:fs";


import {ledger as ledgerLoc} from "../../model/record/PathLayoutModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {TaskStateModel} from "../../model/record/TaskStateModel";
import {TailUtils} from "../../kernel/util/TailUtils";
import {TextUtils} from "../../kernel/util/TextUtils";
import {ReloadContractService, type PolicyChange, type PolicyFreshness} from "./ReloadContractService";
import {EVENT_ZH} from "./TermsService";


/**
 * 本文件的阈值。调参仅在此处修改。
 * 两项阈值随守卫逻辑从 reload.ts 迁入本文件，取值不变。
 */
const LIMITS = Object.freeze({
  // 守卫超过限定时长未更新即视为可能过期；新鲜度写入简报前部。
  policyStaleHours: 12,
  // 记录尾部窗口（字节）：严重异常摘要仅从此处查找，不全量解析记录。
  severeEventTailBytes: 512_000,
});


/**
 * 严重异常事件允许清单：仅这类事件进入监工对话上下文，心跳与过程流水不进入。
 * 采用显式登记而非默认放行：新增过程事件默认不进入，须在此显式登记，避免遗漏配置后心跳流水挤占上下文。
 */
const SEVERE_SUPERVISOR_EVENT =
  /^(worker_killed|worker_looping_killed|worker_gone|worker_launch_failed|dispatch_failed|redispatch_capped|dispatch_forced_finished|policy_error|policy_refused|policy_unstable|stuck_detected|stuck_killed|stuck_escalated|stalled|board_reload_blocked|duplicate_launch_refused|retry_refused|retry_held|dispatch_orphan|dispatch_reaped|dispatch_cascade_diagnosed|dispatch_failure_diagnosed)$/i;

export class ReloadGuardService {
  private static instance: ReloadGuardService | null = null;

  static of(): ReloadGuardService {
    return (ReloadGuardService.instance ??= new ReloadGuardService());
  }

  // 以守卫文件的 mtime 判断新鲜度；`state.json` 的 `rev` 仅记录监工写状态次数，不反映外部改动。
  policyFreshness(root: string): PolicyFreshness {
    const st = TaskStateModel.of().load(root);
    const p = String(st?.policy_path ?? "").trim();
    if (!p) return {path: "", mtime: "", age_hours: null, stale: false};
    try {
      const mt = statSync(p).mtime;
      const age = (Date.now() - mt.getTime()) / 3_600_000;
      return {
        path: p,
        mtime: mt.toISOString(),
        age_hours: Math.round(age * 10) / 10,
        stale: age > LIMITS.policyStaleHours,
      };
    } catch {
      return {path: p, mtime: "", age_hours: null, stale: false};
    }
  }

  notePolicyChange(root: string): PolicyChange | null {
    const fresh = ReloadGuardService.of().policyFreshness(root);
    if (!fresh.path || !fresh.mtime) return null;
    const seenPath = ReloadPathsModel.of().policySeenPath(root);
    const prev = JsonFileUtils.of().readJson<{ path?: string; mtime?: string; at?: string } | null>(seenPath, null);
    const sameFile = String(prev?.path ?? "") === fresh.path;
    if (sameFile && String(prev?.mtime ?? "") === fresh.mtime) return null;

    // 首次登记不算变更，否则每个新任务根均会上报一次守卫变化。
    const from = sameFile ? String(prev?.mtime ?? "") : "";
    const prevAt = Date.parse(String(prev?.at ?? ""));
    const change: PolicyChange = {
      from,
      to: fresh.mtime,
      gap_hours: Number.isFinite(prevAt) ? Math.round(((Date.now() - prevAt) / 3_600_000) * 10) / 10 : null,
    };
    try {
      JsonFileUtils.of().writeJson(seenPath, {path: fresh.path, mtime: fresh.mtime, at: new Date().toISOString()});
    } catch {
      // 写入失败不阻断主流程：下一次比对仍会重试。
    }
    return from ? change : null;
  }

  /** 从记录尾部获取最近的严重异常，每行一条（时间正序，最多 {@link max} 条）；无严重异常时返回空数组。 */
  severeSupervisorEventLines(root: string, max = 8): string[] {
    const rows = TailUtils.of().tailJsonRows(ledgerLoc.events(root), Number.POSITIVE_INFINITY, LIMITS.severeEventTailBytes);
    const out: string[] = [];
    // 事件名与说明完全相同的仅保留最近一条，以兼容旧记录中未经节流的批量重复；不同原因各占一行。
    const seen = new Set<string>();
    for (let i = rows.length - 1; i >= 0 && out.length < max; i -= 1) {
      const e = rows[i]!;
      const name = String(e.event ?? e.kind ?? "");
      if (!SEVERE_SUPERVISOR_EVENT.test(name)) continue;
      const who = String(e.dispatch ?? e.worker ?? "").trim();
      /*
       * 根因字段：失败诊断事件写 `cause` / `summary` / `evidence`，其余事件沿用原因字段。
       * 有根因列时拼接在最前，使对话上下文直接显示“哪一类原因、结论是什么”，而不只是显示单一现象。
       */
      const cause = String(e.cause ?? "").trim();
      const summary = TextUtils.oneLine(String(e.summary ?? ""));
      const rootCause = cause ? `${cause}｜${summary || "无结论"}` : "";
      const detail = TextUtils.oneLine(
        String(e.text ?? e.reason ?? e.error ?? e.why ?? e.detail ?? e.note ?? ""),
      ).slice(0, 160);
      const shown = [rootCause, detail].filter(Boolean).join(" · ").slice(0, 200);
      const dedupeKey = `${name}|${who}|${shown}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const at = ClockUtils.dateTimeOf(e.at).slice(5, 16);
      // `repeat` 记录节流写入累计的次数：连续发生 N 次仅记录一条，此处按原值标注。
      const rep = Number(e.repeat ?? 0);
      const times = Number.isFinite(rep) && rep > 1 ? ` ×${rep}` : "";
      out.push(`- ${at} ${EVENT_ZH[name] ?? name}${who ? `（${who}）` : ""}${shown ? `：${shown}` : ""}${times}`);
    }
    return out.reverse();
  }
}
