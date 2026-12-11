/** 越界与删除的申请记录（`.capitalist/guard/requests.jsonl`）：只追加、不改写已有行。
 *  四类事件 request / reason / decision / used，状态由事件顺序推出而不是字段。
 *  批准按「动作 + 路径集合」绑定、使用一次即作废——时间窗会让一次批准一并放行同目录的写入。 */
import {GuardLedgerModel} from "./GuardLedgerModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {guard as guardLoc} from "../record/PathLayoutModel";
import type {ActionKind} from "../../kernel/Types";
import {LocalGuardRules} from "../rules/LocalGuardRules";


// 申请类型：允许范围外的操作，或任意删除。
export const GUARD_KIND = Object.freeze({
  outside: "outside",
  delete: "delete",
} as const);


export type GuardKind = (typeof GUARD_KIND)[keyof typeof GUARD_KIND];


// 裁决结果。`escalate` 表示监工无法判断，转给用户。
export const GUARD_VERDICT = Object.freeze({
  allow: "allow",
  deny: "deny",
  escalate: "escalate",
} as const);


export type GuardVerdict = (typeof GUARD_VERDICT)[keyof typeof GUARD_VERDICT];


// 申请的状态。
export const GUARD_STATUS = Object.freeze({
  open: "open",
  allowed: "allowed",
  denied: "denied",
  escalated: "escalated",
} as const);


export type GuardStatus = (typeof GUARD_STATUS)[keyof typeof GUARD_STATUS];


// 折叠后的申请。
export interface GuardRequest {
  id: string;
  at: string;
  atTs: number;
  kind: GuardKind;
  action: ActionKind;
  tool: string;
  command: string;
  paths: string[];
  worker: string;
  dispatch: string;
  // 工作进程补充的理由；未补充时为空串。
  reason: string;
  status: GuardStatus;
  // 批准是否已被使用。一次批准只使用一次。
  used: boolean;
  // 裁决说明。
  why: string;
  // 拒绝时给出的替代做法。
  alternative: string;
  // 裁决方与时间。
  by: "supervisor" | "user" | "";
  decidedTs: number;
  // 转用户裁决时登记的问题 id，用户裁决后关闭对应问题。
  ask: string;
}


type Row =
  | {
  type: "request";
  id: string;
  at: string;
  at_ts: number;
  kind: GuardKind;
  action: ActionKind;
  tool: string;
  command: string;
  paths: string[];
  worker: string;
  dispatch: string;
}
  | { type: "reason"; id: string; at_ts: number; reason: string; paths?: string[] }
  | {
  type: "decision";
  id: string;
  at_ts: number;
  verdict: GuardVerdict;
  by: "supervisor" | "user";
  why: string;
  alternative: string;
  ask?: string;
}
  | { type: "used"; id: string; at_ts: number };

export class GuardRequestsModel {
  private static instance: GuardRequestsModel | null = null;

  static of(): GuardRequestsModel {
    return (GuardRequestsModel.instance ??= new GuardRequestsModel());
  }

  guardLedgerPath(root: string): string {
    return guardLoc.requests(root);
  }

  // 逐行折叠成申请列表，保持写入顺序。
  readGuardRequests(root: string): GuardRequest[] {
    const out = new Map<string, GuardRequest>();
    for (const raw of JsonFileUtils.of().readJsonl<Row>(GuardRequestsModel.of().guardLedgerPath(root))) {
      const id = String((raw as { id?: unknown }).id ?? "");
      if (!id) continue;

      if (raw.type === "request") {
        out.set(id, {
          id,
          at: String(raw.at ?? ""),
          atTs: Number(raw.at_ts ?? 0),
          kind: raw.kind === GUARD_KIND.delete ? GUARD_KIND.delete : GUARD_KIND.outside,
          action: raw.action === GUARD_KIND.delete || raw.action === "write" ? raw.action : "read",
          tool: String(raw.tool ?? ""),
          command: String(raw.command ?? ""),
          paths: Array.isArray(raw.paths) ? raw.paths.map(String) : [],
          worker: String(raw.worker ?? ""),
          dispatch: String(raw.dispatch ?? ""),
          reason: "",
          status: GUARD_STATUS.open,
          used: false,
          why: "",
          alternative: "",
          by: "",
          decidedTs: 0,
          ask: "",
        });
        continue;
      }

      const rec = out.get(id);
      if (!rec) continue;

      if (raw.type === "reason") {
        rec.reason = String(raw.reason ?? "").trim();
        if (Array.isArray(raw.paths) && raw.paths.length > 0) rec.paths = raw.paths.map(String);
        continue;
      }
      if (raw.type === "decision") {
        rec.status =
          raw.verdict === GUARD_VERDICT.allow
            ? GUARD_STATUS.allowed
            : raw.verdict === GUARD_VERDICT.deny
              ? GUARD_STATUS.denied
              : GUARD_STATUS.escalated;
        rec.by = raw.by === "user" ? "user" : "supervisor";
        rec.why = String(raw.why ?? "");
        rec.alternative = String(raw.alternative ?? "");
        rec.decidedTs = Number(raw.at_ts ?? 0);
        if (raw.ask) rec.ask = String(raw.ask);
        continue;
      }
      if (raw.type === "used") rec.used = true;
    }
    return [...out.values()];
  }

  // 仍在等待裁决的申请。
  openGuardRequests(root: string): GuardRequest[] {
    return GuardRequestsModel.of().readGuardRequests(root).filter((r) => r.status === GUARD_STATUS.open);
  }

  // 已提交理由、可以裁决的申请。
  reasonedGuardRequests(root: string): GuardRequest[] {
    return GuardRequestsModel.of().openGuardRequests(root).filter((r) => r.reason.trim() !== "");
  }

  // 同指纹且仍在等待的申请，用于避免同一动作重复入队。
  findOpenByFingerprint(root: string, fp: string): GuardRequest | null {
    // 指纹不进记录，按记录实时计算，避免记录字段与判定规则漂移。
    for (const rec of GuardRequestsModel.of().readGuardRequests(root)) {
      if (rec.status !== GUARD_STATUS.open) continue;
      if (GuardLedgerModel.of().fingerprintOf(rec.kind, rec.action, rec.paths) === fp) return rec;
    }
    return null;
  }

  /**
   * 同一问题反复出现时的追加提示。第 1 次不提示，第 3 次要求登记后再停手。
   *
   * 拦截文案共用同一份：越界、删除、红线三类拦截均要在同一时刻升级到“停手等裁决”。
   */
  escalation(nth: number): string {
    if (nth <= 1) return "";
    if (nth === 2) return "\n\n（同一问题第 2 次：更换做法，不要重试同一条命令。）";
    return '\n\n（同一问题第 3 次：停手，先 capitalist ask "<为什么反复失败>" 登记，等待监工裁决。）';
  }

  /**
   * 判断指定动作是否已获批准且未使用。
   *
   * @returns 命中的申请；无时返回 null。
   */
  approvedFor(
    root: string,
    kind: GuardKind,
    action: ActionKind,
    paths: readonly string[],
  ): GuardRequest | null {
    const fp = GuardLedgerModel.of().fingerprintOf(kind, action, paths);
    for (const rec of GuardRequestsModel.of().readGuardRequests(root)) {
      if (rec.status !== GUARD_STATUS.allowed || rec.used) continue;
      if (GuardLedgerModel.of().fingerprintOf(rec.kind, rec.action, rec.paths) === fp) return rec;
    }
    return null;
  }
}
