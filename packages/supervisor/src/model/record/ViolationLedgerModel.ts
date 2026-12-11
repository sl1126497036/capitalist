import {SessionEntry, ViolationRecord, LedgerModel, ViolationInput} from "./LedgerModel";
import {SessionLedgerModel} from "./SessionLedgerModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {ledger as ledgerLoc} from "./PathLayoutModel";

const LIMITS = Object.freeze({

  dedupeWindowSec: 60,

  reviewKeep: 60,
});
type Sessions = Record<string, SessionEntry>;

export class ViolationLedgerModel {
  private static instance: ViolationLedgerModel | null = null;

  static of(): ViolationLedgerModel {
    return (ViolationLedgerModel.instance ??= new ViolationLedgerModel());
  }

  /**
   * 读全部违规记录，按文件中的先后顺序返回。
   *
   * 格式错误的行跳过，不影响其余记录。
   */
  loadViolations(root: string): ViolationRecord[] {
    return JsonFileUtils.of().readJsonl<ViolationRecord>(LedgerModel.of().violationsPath(root));
  }

  /**
   * 某规则在本会话的累计次数。已消解的记录也计入：次数用于判断“第几次违规”，与是否已结案无关。
   *
   * @returns 命中条数；未写 `session` 的历史记录不计入任何会话。
   */
  violationCount(root: string, rule: string, session: string): number {
    return ViolationLedgerModel.of().loadViolations(root).filter((v) => v.rule === rule && v.session === session).length;
  }

  /**
   * 记一条违规。
   *
   * `level` 写的是重复次数（1 / 2 / 3），不是规则强度：TS 版早期在同一个键上写过
   * `BLOCK` / `NEED_USER`，与 Python 版的次数互相读成 0。两边统一写入次数。
   */
  recordViolation(
    root: string,
    v: ViolationInput,
  ): { nth: number; level: number; recorded: boolean } {
    const session = v.session ?? "";
    const evidence = LedgerModel.of().normEvidence(v.evidence);

    if (this.recentDuplicate(root, v.rule, evidence, session, v.forever === true)) {
      const n = ViolationLedgerModel.of().violationCount(root, v.rule, session);
      return {nth: n, level: n <= 1 ? 1 : n === 2 ? 2 : 3, recorded: false};
    }

    const nth = ViolationLedgerModel.of().violationCount(root, v.rule, session) + 1;
    const level = nth === 1 ? 1 : nth === 2 ? 2 : 3;

    const written = JsonFileUtils.of().appendJsonl(LedgerModel.of().violationsPath(root), {
      at: new Date().toISOString(),
      at_ts: Date.now() / 1000,
      session,
      role: SessionLedgerModel.of().currentSession(root, session)?.role ?? "unknown",
      kind: v.kind ?? "",
      rule: v.rule,
      label: v.label,
      fix: v.fix ?? "",
      evidence,
      decision: v.decision ?? "",
      nth,
      level,
      resolved: false,
    });
    // appendJsonl 在写入失败时返回 false 且不抛异常：这里必须把真实结果传递给调用方，
    // 否则调用方会误判违规已记录，实际记录中没有内容。
    return {nth, level, recorded: written};
  }

  /**
   * 某会话未消解的违规，按规则各取最新一条，次数降序。
   *
   * @returns 违规记录；无未消解项时返回空数组。
   */
  openViolations(root: string, session?: string): ViolationRecord[] {
    const best = new Map<string, ViolationRecord>();
    for (const v of ViolationLedgerModel.of().loadViolations(root)) {
      if (v.resolved) continue;
      // 会话未指定时不按会话过滤，与 resolveViolations 保持同一规则。
      if (session !== undefined && (v.session ?? "") !== session) continue;
      const rule = String(v.rule ?? "");
      const cur = best.get(rule);
      if (!cur || Number(v.nth ?? 0) >= Number(cur.nth ?? 0)) best.set(rule, v);
    }
    return [...best.values()].sort((a, b) => Number(b.nth ?? 0) - Number(a.nth ?? 0));
  }

  /**
   * 将违规标记为已纠正。
   *
   * @param opts.rule 指定规则。为空则清除指定会话的全部记录。
   * @param opts.note 纠正说明，写入记录的 `fix` 字段。
   * @returns 改动条数。
   */
  resolveViolations(
    root: string,
    opts: { rule?: string | undefined; session?: string | undefined; note?: string } = {},
  ): number {
    const rows = ViolationLedgerModel.of().loadViolations(root);
    const now = new Date().toISOString();
    let n = 0;
    for (const v of rows) {
      if (v.resolved) continue;
      // 会话未指定时不做会话过滤。
      if (opts.session !== undefined && (v.session ?? "") !== opts.session) continue;
      if (opts.rule && v.rule !== opts.rule) continue;
      v.resolved = true;
      v.resolved_at = now;
      if (opts.note) v.fix = opts.note;
      n += 1;
    }
    if (n > 0) JsonFileUtils.of().writeJsonl(LedgerModel.of().violationsPath(root), rows);
    return n;
  }


  /**
   * 同一会话、同一规则、同一内容是否刚刚记过。
   *
   * 与归档的 Python 实现 `_recent_duplicate` 逐条对齐：已消解的记录不参与去重，
   * 监工结案后再次违规属于一次新的违规，不应被已结案记录抵消。
   */
  private recentDuplicate(
    root: string,
    rule: string,
    evidence: string,
    session: string,
    forever: boolean,
  ): boolean {
    const ev = LedgerModel.of().normEvidence(evidence);
    const rows = ViolationLedgerModel.of().loadViolations(root);
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const v = rows[i];
      if (!v || v.rule !== rule || (v.session ?? "") !== session) continue;
      if (LedgerModel.of().normEvidence(v.evidence) !== ev) return false;
      if (v.resolved) return false;
      if (forever) return true;
      const at = Number(v.at_ts ?? 0);
      return at > 0 && Date.now() / 1000 - at <= LIMITS.dedupeWindowSec;
    }
    return false;
  }
}
