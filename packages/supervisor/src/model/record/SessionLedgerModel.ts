import {LedgerModel, SessionEntry} from "./LedgerModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {ledger as ledgerLoc} from "./PathLayoutModel";

const LIMITS = Object.freeze({

  dedupeWindowSec: 60,

  reviewKeep: 60,
});
type Sessions = Record<string, SessionEntry>;

export class SessionLedgerModel {
  private static instance: SessionLedgerModel | null = null;

  static of(): SessionLedgerModel {
    return (SessionLedgerModel.instance ??= new SessionLedgerModel());
  }

  /**
   * 读全部会话记录。
   *
   * @returns 会话 id -> 记录。文件不存在或内容不是对象时返回空对象。
   */
  loadSessions(root: string): Sessions {
    const d = JsonFileUtils.of().readJson<Sessions>(LedgerModel.of().sessionsPath(root), {});
    return d && typeof d === "object" && !Array.isArray(d) ? d : {};
  }

  /**
   * 写全部会话记录。整份覆盖写入。
   *
   * @throws 写入失败时抛出。
   */
  saveSessions(root: string, data: Sessions): void {
    JsonFileUtils.of().writeJson(LedgerModel.of().sessionsPath(root), data);
  }

  /**
   * 登记或更新一个会话。
   *
   * 多进程下这是判断“哪些会话仍在运行”的唯一依据：hook 每次运行均更新一次，
   * `capitalist sessions` 据此判断哪些会话仍在运行、哪些已经交接出去。
   *
   * @param patch 要更新的字段。`tokens` 只增不减；`compact` 为 true 时压缩计数加一。
   */
  touchSession(
    root: string,
    id: string,
    patch: { role?: string; tokens?: number; compact?: boolean } = {},
  ): SessionEntry {
    const all = SessionLedgerModel.of().loadSessions(root);
    const now = new Date().toISOString();
    const cur: SessionEntry =
      all[id] ?? {role: "unknown", first_seen: now, last_seen: now, retired: false};

    if (patch.role && !cur.retired) cur.role = patch.role;
    if (typeof patch.tokens === "number" && patch.tokens > 0) {
      cur.tokens = Math.max(cur.tokens ?? 0, patch.tokens);
    }
    if (patch.compact) cur.compacts = (cur.compacts ?? 0) + 1;
    cur.last_seen = now;

    all[id] = cur;
    SessionLedgerModel.of().saveSessions(root, all);
    return cur;
  }

  /**
   * 取会话记录。
   *
   * @returns 记录；会话不存在时返回 null。
   */
  currentSession(root: string, id: string): SessionEntry | null {
    return SessionLedgerModel.of().loadSessions(root)[id] ?? null;
  }

  /**
   * 标记会话已交接。
   *
   * @param note 交接说明，写入记录的 `note` 字段。
   * @returns 会话不存在时返回 false；已标记过时同样返回 false。
   */
  retireSession(root: string, id: string, note = ""): boolean {
    const all = SessionLedgerModel.of().loadSessions(root);
    const cur = all[id];
    if (!cur) return false;
    cur.retired = true;
    cur.last_seen = new Date().toISOString();
    if (note) cur.note = note;
    SessionLedgerModel.of().saveSessions(root, all);
    return true;
  }
}
