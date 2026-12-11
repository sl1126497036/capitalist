import {SessionEntry, LedgerModel, ReviewRecord} from "./LedgerModel";
import {ViolationLedgerModel} from "./ViolationLedgerModel";
import {SessionLedgerModel} from "./SessionLedgerModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {ledger as ledgerLoc} from "./PathLayoutModel";

const LIMITS = Object.freeze({

  dedupeWindowSec: 60,

  reviewKeep: 60,
});
type Sessions = Record<string, SessionEntry>;

export class ReviewLedgerModel {
  private static instance: ReviewLedgerModel | null = null;

  static of(): ReviewLedgerModel {
    return (ReviewLedgerModel.instance ??= new ReviewLedgerModel());
  }

  // 登记一个待复核动作。同一动作不重复登记。
  recordReview(
    root: string,
    r: { rule: string; label: string; why?: string; evidence: string; decision?: string; session?: string },
  ): boolean {
    const ev = LedgerModel.of().normEvidence(r.evidence);
    const rows = JsonFileUtils.of().readJsonl<ReviewRecord>(LedgerModel.of().reviewPath(root));
    if (rows.some((v) => LedgerModel.of().normEvidence(v.evidence) === ev && !v.resolved)) return false;

    rows.push({
      at: new Date().toISOString(),
      at_ts: Date.now() / 1000,
      session: r.session ?? "",
      role: SessionLedgerModel.of().currentSession(root, r.session ?? "")?.role ?? "unknown",
      rule: r.rule,
      label: r.label,
      why: r.why ?? "",
      evidence: ev,
      decision: r.decision ?? "",
      resolved: false,
    });

    JsonFileUtils.of().writeJsonl(LedgerModel.of().reviewPath(root), rows.slice(-LIMITS.reviewKeep));
    return true;
  }

  /**
   * 待复核队列中未消解的记录。
   */
  openReviews(root: string): ReviewRecord[] {
    return JsonFileUtils.of().readJsonl<ReviewRecord>(LedgerModel.of().reviewPath(root)).filter((r) => !r.resolved);
  }

  /**
   * 消解待复核项。下标或证据子串命中即消解。
   *
   * @param match 下标（纯数字）或证据子串。空匹配不做任何改动。
   * @returns 改动条数。
   */
  resolveReviews(root: string, match: string): number {
    const rows = JsonFileUtils.of().readJsonl<ReviewRecord>(LedgerModel.of().reviewPath(root));
    const raw = String(match ?? "").trim();
    const idx = Number(raw);
    const byIndex = raw !== "" && Number.isInteger(idx) && idx >= 0;
    // 空匹配是任何字符串的子串：不拦截就会一次消解整个队列，且表现为“匹配成功”。
    const needle = LedgerModel.of().normEvidence(raw);
    if (!byIndex && !needle) return 0;

    let n = 0;
    rows.forEach((r, i) => {
      if (r.resolved) return;
      const hit = byIndex && i === idx
        ? true
        : needle !== "" && LedgerModel.of().normEvidence(r.evidence).includes(needle);
      if (!hit) return;
      r.resolved = true;
      n += 1;
    });
    if (n > 0) JsonFileUtils.of().writeJsonl(LedgerModel.of().reviewPath(root), rows);
    return n;
  }
}
