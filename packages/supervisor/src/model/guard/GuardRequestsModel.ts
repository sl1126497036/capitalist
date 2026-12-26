/** 越界、删除与脚本审核的申请记录（`.capitalist/guard/requests.jsonl`）：只追加、不改写已有行。
 *  五类事件 request / reason / decision / used / void，状态由事件顺序推出，而非字段。
 *  `void` 表示所属派单已取消、结束或不存在，等待中的申请随之作废，不再阻塞调度或弹出裁决窗。
 *  批准按“动作 + 路径集合”绑定：默认使用一次即作废——时间窗会让一次批准一并放行同目录的写入。
 *  越界只读的批准可带 `dispatch` 作用域，在本派单内按同一指纹复用，不因单次使用失效。
 *  脚本审核按“文件 + 行 + 形状 + 内容哈希”绑定：文件改动后，原批复失效。 */
import {GuardLedgerModel} from "./GuardLedgerModel";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {guard as guardLoc} from "../record/PathLayoutModel";
import type {ActionKind} from "../../kernel/Types";
import {LocalGuardRules} from "../rules/LocalGuardRules";


// 申请类型：允许范围外的操作、任意删除、脚本里目标不可解析的破坏性动作，或全盘与超范围搜索。
export const GUARD_KIND = Object.freeze({
  outside: "outside",
  delete: "delete",
  script: "script",
  search: "search",
} as const);


export type GuardKind = (typeof GUARD_KIND)[keyof typeof GUARD_KIND];


/**
 * 脚本审核的一处命中：定位、形状与判定对象。
 *
 * 形状用于绑定批复；`expr` 是命中的表达式（截取 160 字），`why` 是不可解析的原因（≤100 字）。
 */
export interface ScriptHitRef {
  line: number;
  shape: string;
  expr: string;
  target: string;
  why: string;
}


/**
 * 脚本审核的载荷：只带定位与判定对象，不含整份脚本。
 * 载荷在入队时由守卫生成，无需工作进程补理由：静态判定已写明无法确认的对象。
 * 同一文件的命中合并进一条载荷，最多 3 处。
 */
export interface ScriptPayload {
  // 脚本路径（相对命令的解析基准）。
  file: string;
  // 文件内容哈希：文件改动一个字节后，原批复失效。
  hash: string;
  // 命中的位置与形状，最多 3 处。
  hits: ScriptHitRef[];
  // 是否允许“本文件本形状”批复。策略关闭后只放行本次。
  allow_file: boolean;
}


// 批复的作用域：仅限本次，本文件本形状在内容改动前有效，或本派单内复用（越界只读）。
export const GUARD_SCOPE = Object.freeze({
  once: "once",
  file: "file",
  // 本派单内复用：同指纹的越界只读批准可重复命中，不因单次使用作废。写入与删除不设该作用域。
  dispatch: "dispatch",
} as const);


export type GuardScope = (typeof GUARD_SCOPE)[keyof typeof GUARD_SCOPE];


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
  void: "void",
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
  // 工作进程补充的理由；未补充时为空串。脚本审核的说明在 `script` 里。
  reason: string;
  status: GuardStatus;
  // 批准是否已被使用。一次批准只使用一次；“本文件本形状”批复按内容哈希失效，不因使用次数作废。
  used: boolean;
  // 裁决说明。
  why: string;
  // 拒绝时给出的替代做法。脚本审核拒绝时写固定理由枚举。
  alternative: string;
  // 裁决方与时间。
  by: "supervisor" | "user" | "";
  decidedTs: number;
  // 脚本审核的载荷；其余类型为 null。
  script: ScriptPayload | null;
  // 批复作用域；尚未裁决时为空串。
  scope: GuardScope | "";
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
  script?: ScriptPayload;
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
  scope?: GuardScope;
}
  | { type: "used"; id: string; at_ts: number }
  | { type: "void"; id: string; at_ts: number; reason: string };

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
        out.set(id, this.requestFromRow(raw, id));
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
        rec.scope =
          raw.scope === GUARD_SCOPE.file
            ? GUARD_SCOPE.file
            : raw.scope === GUARD_SCOPE.once
              ? GUARD_SCOPE.once
              : raw.scope === GUARD_SCOPE.dispatch
                ? GUARD_SCOPE.dispatch
                : "";
        continue;
      }
      if (raw.type === "void") {
        rec.status = GUARD_STATUS.void;
        continue;
      }
      if (raw.type === "used") rec.used = true;
    }
    return [...out.values()];
  }

  // 折叠一条 request 事件为申请对象；kind 不在已知范围时回退越界类，兼容旧记录。
  private requestFromRow(raw: Extract<Row, {type: "request"}>, id: string): GuardRequest {
    const knownKinds = [GUARD_KIND.delete, GUARD_KIND.script, GUARD_KIND.search] as readonly string[];
    const kind: GuardKind = knownKinds.includes(raw.kind) ? raw.kind : GUARD_KIND.outside;
    return {
      id,
      at: String(raw.at ?? ""),
      atTs: Number(raw.at_ts ?? 0),
      kind,
      action: this.actionOf(raw.action),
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
      script: this.payloadOf(raw.script),
      scope: "",
    };
  }

  // 动作类型的折叠：脚本审核记 `command`，非法值与缺失值按读取处理。
  private actionOf(raw: unknown): ActionKind {
    return raw === "delete" || raw === "write" || raw === "command" ? raw : "read";
  }

  // 脚本载荷的折叠。字段缺失或类型不符时按无载荷处理，不完整的记录不进入审核。
  private payloadOf(raw: unknown): ScriptPayload | null {
    if (!raw || typeof raw !== "object") return null;
    const s = raw as Partial<ScriptPayload>;
    if (typeof s.file !== "string" || !s.file) return null;
    const hits = Array.isArray(s.hits) ? s.hits.map((x) => GuardRequestsModel.of().hitRefOf(x)).filter((x): x is ScriptHitRef => x !== null) : [];
    if (hits.length === 0) return null;
    return {
      file: s.file,
      hash: String(s.hash ?? ""),
      hits,
      allow_file: s.allow_file === true,
    };
  }

  // 单处命中的折叠。行号非数值时丢弃该处，其余字段正常保留。
  private hitRefOf(raw: unknown): ScriptHitRef | null {
    if (!raw || typeof raw !== "object") return null;
    const h = raw as Partial<ScriptHitRef>;
    if (!Number.isFinite(Number(h.line))) return null;
    return {
      line: Number(h.line),
      shape: String(h.shape ?? ""),
      expr: String(h.expr ?? ""),
      target: String(h.target ?? ""),
      why: String(h.why ?? ""),
    };
  }

  // 仍在等待裁决的申请。
  openGuardRequests(root: string): GuardRequest[] {
    return GuardRequestsModel.of().readGuardRequests(root).filter((r) => r.status === GUARD_STATUS.open);
  }

  /*
   * 可以裁决的申请：脚本审核载荷已生成、大范围搜索依据路径与派单目标即可判定，两者都无需工作进程补充理由；
   * 越界与删除需要工作进程说明用途，因此仍要求理由非空。
   */
  reasonedGuardRequests(root: string): GuardRequest[] {
    return GuardRequestsModel.of().openGuardRequests(root).filter(
      (r) => r.kind === GUARD_KIND.script || r.kind === GUARD_KIND.search || r.reason.trim() !== "",
    );
  }

  // 同指纹且仍在流程中的申请（待裁决或已升级用户），用于阻止裁决前重复入队。
  findActiveByFingerprint(root: string, fp: string): GuardRequest | null {
    for (const rec of GuardRequestsModel.of().readGuardRequests(root)) {
      if (rec.status !== GUARD_STATUS.open && rec.status !== GUARD_STATUS.escalated) continue;
      if (GuardLedgerModel.of().fingerprintOf(rec.kind, rec.action, rec.paths) === fp) return rec;
    }
    return null;
  }

  // 脚本审核的申请，按写入顺序。用于计算每任务预算与合并窗口。
  scriptRequests(root: string): GuardRequest[] {
    return GuardRequestsModel.of().readGuardRequests(root).filter((r) => r.kind === GUARD_KIND.script);
  }

  // 同指纹且仍在等待的申请，用于避免同一动作重复入队。
  findOpenByFingerprint(root: string, fp: string): GuardRequest | null {
    // 指纹不写入记录，按记录实时计算，避免记录字段与判定规则漂移。
    for (const rec of GuardRequestsModel.of().readGuardRequests(root)) {
      if (rec.status !== GUARD_STATUS.open) continue;
      if (GuardLedgerModel.of().fingerprintOf(rec.kind, rec.action, rec.paths) === fp) return rec;
    }
    return null;
  }

  /**
   * 同一问题反复出现时的追加提示。第 1 次不提示，第 3 次要求登记后停止操作。
   *
   * 拦截文案共用同一份：越界、删除、红线三类拦截均在同一时刻升级为停止操作并等待裁决。
   */
  escalation(nth: number): string {
    if (nth <= 1) return "";
    if (nth === 2) return "\n\n（同一问题第 2 次：更换做法，不要重试同一条命令。）";
    return '\n\n（同一问题第 3 次：停止当前操作，先执行 capitalist ask "<为什么反复失败>" 登记，等待监工裁决。）';
  }

  /**
   * 判断指定动作是否已获批准。
   *
   * 一次一用（`once`）的批准使用后即失效；本派单复用（`dispatch`）的批准仅要求派单标识一致，
   * 不因 `used` 失效——同一命令在本派单内重复执行无需再次询问。越界只读采用复用，写入与删除仍一次一用。
   *
   * @param dispatch 当前派单 id；为空时不命中复用作用域，只认一次一用，保证无派单上下文时不放行复用。
   * @returns 命中的申请；无时返回 null。
   */
  approvedFor(
    root: string,
    kind: GuardKind,
    action: ActionKind,
    paths: readonly string[],
    dispatch = "",
  ): GuardRequest | null {
    const fp = GuardLedgerModel.of().fingerprintOf(kind, action, paths);
    for (const rec of GuardRequestsModel.of().readGuardRequests(root)) {
      if (rec.status !== GUARD_STATUS.allowed) continue;
      if (rec.scope === GUARD_SCOPE.dispatch) {
        if (!dispatch || rec.dispatch !== dispatch) continue;
      } else if (rec.used) {
        continue;
      }
      if (GuardLedgerModel.of().fingerprintOf(rec.kind, rec.action, rec.paths) === fp) return rec;
    }
    return null;
  }

  /**
   * 脚本审核的批复是否覆盖该命中。
   * 绑定条件是“文件 + 形状 + 表达式 + 内容哈希”：文件改动一个字节后，哈希不同，原批复不再命中；
   * 行号不参与绑定，插行导致的行号平移不影响已批复的写法。
   * 一条批复覆盖其载荷里列出的全部命中。“本文件本形状”批复不因使用次数作废，只按内容失效；
   * 本次放行由调用方使用后标记。
   */
  approvedScriptFor(root: string, hit: {file: string; line: number; shape: string; hash: string; expr: string}): GuardRequest | null {
    const file = LocalGuardRules.of().normLocal(hit.file, root);
    for (const rec of GuardRequestsModel.of().readGuardRequests(root)) {
      if (rec.kind !== GUARD_KIND.script || rec.status !== GUARD_STATUS.allowed) continue;
      const payload = rec.script;
      if (!payload) continue;
      // 本次放行使用一次即作废；本文件本形状只核对内容是否与批复时一致。
      if (rec.used && rec.scope !== GUARD_SCOPE.file) continue;
      if (LocalGuardRules.of().normLocal(payload.file, root) !== file) continue;
      if (payload.hash !== hit.hash) continue;
      /**
       * 只核对形状与表达式：批复针对该写法，行号平移不影响；
       * 同文件里同形状但写法不同的另一处，不能沿用该批复放行。
       */
      if (!payload.hits.some((x) => x.shape === hit.shape && x.expr === hit.expr)) continue;
      return rec;
    }
    return null;
  }
}
