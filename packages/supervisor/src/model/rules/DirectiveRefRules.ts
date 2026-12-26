import {Directive, DirectivesModel, DirectiveScope} from "../dispatch/DirectivesModel";
import {AttachmentsRules} from "../rules/AttachmentsRules";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {ledger as ledgerLoc} from "../record/PathLayoutModel";

const DIRECTIVE_TAG = /^\[([^\]\n]{1,24})\]\s*([\s\S]+)$/;

export class DirectiveRefRules {
  private static instance: DirectiveRefRules | null = null;

  static of(): DirectiveRefRules {
    return (DirectiveRefRules.instance ??= new DirectiveRefRules());
  }

  isDirectiveOpen(r: Directive): boolean {
    if (r.outcome) return false;
    if (r.delivered) return true;
    return r.consumed !== true;
  }

  /** 插话的归属派单：送达后固定为实际接收的派单，未送达时为空。 */
  ownerOf(r: Directive): string {
    return String(r.delivered_by || r.consumed_by || "").trim();
  }

  /** 是否需要工作进程在 `capitalist report --outcome` 中给出落实结论；监工通知无需。 */
  requiresOutcome(r: Directive): boolean {
    return !String(r.notice ?? "").trim();
  }

  /**
   * 一条插话的对外编号：回报结论、拼入派单、界面回显均使用该编号。
   *
   * 优先采用记录自带的消息编号 `id`（监工来源形如 `19-S-…`，用户来源与触发该插话的用户消息同号）；
   * 旧记录无 `id` 时回退到 `msg_id`，再回退到写入时间。三者均在记录里唯一。
   */
  directiveRef(r: Directive): string {
    return String(r.id ?? "") || String(r.msg_id ?? "") || String(r.at ?? "");
  }

  /**
   * 对外的可抄写编号：一律用消息编号，与界面显示同一串。
   *
   * 本模块不返回 `@行号`：行号是记录下标，全局递增，用户看到“本派单只插一次话却是 @3”难以理解，
   * 且与 `PARENT: @1` 的同批派单序同形不同义。每条插话写入时就带消息编号，回报时直接引用该编号。
   * 只有既无 `id` 又无 `msg_id` 的旧记录才回退到 {@link directiveRef} 的时间形态。
   */
  directiveShortRef(r: Directive): string {
    return DirectiveRefRules.of().directiveRef(r);
  }

  /**
   * 按编号找插话。`ref` 可以是 `msg_id`，也可以是写入时间（见 {@link directiveRef}）。
   */
  directiveByRef(root: string, ref: string): Directive | undefined {
    const key = String(ref ?? "").trim();
    if (!key) return undefined;
    return DirectivesModel.of().listDirectives(root).find((r) => DirectiveRefRules.of().directiveRef(r) === key);
  }

  // 拆出分类标签与正文；无标签时 tag 为空、body 为原文。
  splitDirectiveTag(text: string): { tag: string; body: string } {
    const raw = String(text ?? "");
    const m = DIRECTIVE_TAG.exec(raw);
    return m ? {tag: String(m[1]).trim(), body: String(m[2]).trim()} : {tag: "", body: raw};
  }

  isWorkerRef(v: string): boolean {
    const s = String(v ?? "").trim();
    // 进程号（`2-P1`）算 worker；纯数字不再是 worker，避免与任务号同形。
    return /^\d+-P\d+$/.test(s);
  }

  /**
   * 派单 -> 所属会话的键（有分片取分片名；无分片时取 `x派生链尾号`）。
   * 会话键是任务身份，生命周期长于派单和进程：重派出的多个派单共用该键，`thread-no.json` 也按该键分配编号。
   * 若落到派单 id 或进程 id 上，一次重派就换一代身份，该键随之失效。看板与调度层共用本函数，各写一遍必然产生偏差。
   */
  laneKeyOf(d: {
    shard?: string | null | undefined;
    lineage?: string | undefined;
    id?: string | undefined;
  }): string {
    const sh = String(d.shard ?? "").trim().toLowerCase();
    if (sh) return sh;
    // 用 `||` 不用 `??`：空串也要回退到 id。
    const l = String(d.lineage || d.id || "").trim();
    // x 前缀：避免与真正的分片名冲突（分片名不会以 x 开头）。
    return l ? `x${l.slice(-6)}` : "main";
  }

  directiveMatches(r: Directive, scope: DirectiveScope): boolean {
    const target = String((r as { target?: string }).target ?? "");
    /*
     * 批量记录必须写明目标派单：缺 `target` 的批量记录按损坏处理，任何派单均不领取。
     * 走到下面按分片回退时，一处追加就会被同分片所有派单领取，这正是批量路径要排除的广播形态。
     */
    if (String(r.batch_id ?? "").trim() && !target.trim()) return false;
    if (target) {
      if (target === String(scope.dispatchId ?? "")) return true;
      if (target === String(scope.lineage ?? "")) return true;
      if (target === String(scope.workerId ?? "")) return true;
      // 针对某一个进程的消息，绝不转给其他进程。
      if (DirectiveRefRules.of().isWorkerRef(target)) return false;
      // 链归并：target 指向的是同一条链上的另一个派单，也算同一派单的。
      const chain = scope.lineageOf?.(target) ?? "";
      if (chain && chain === String(scope.lineage ?? "")) return true;
      /*
       * 批量记录只认精确目标与同链：目标不匹配时不再按分片回退。
       * 回退机制本是给“目标派单已被重派替代”的单条追加保留的退路，批量照搬就会将一处追加投递给同分片所有派单。
       */
      if (String(r.batch_id ?? "").trim()) return false;
      // 目标派单不存在（失败重派生成新 id、新派生链）时，同分片的下一次补派仍然归属当前分片。
      return Boolean(r.shard) && r.shard === String(scope.shard ?? "");
    }

    const rl = String(r.lineage ?? "");
    if (rl) return rl === String(scope.lineage ?? "");

    const rt = String((r as { thread?: string }).thread ?? "");
    if (rt) {
      /*
       * 两种形状，两套判定。进程号（`2-P1`）是进程 id：一台进程的私信，只认该进程自身，进程退出即作废。
       * 其余形状（`s1/x00ns0z`、`u1/main`）是会话键：该会话重派出的新进程要读。
       * 不能只判 `rt === scope.workerId`：会话键永不等于 worker id，否则看板发出的消息必然失配且不报异常。
       */
      if (DirectiveRefRules.of().isWorkerRef(rt)) return rt === String(scope.workerId ?? "");
      const lane = String((r as { lane?: string }).lane ?? "") || rt;
      return Boolean(scope.lane) && lane === String(scope.lane);
    }

    const rlane = String((r as { lane?: string }).lane ?? "");
    if (rlane) return Boolean(scope.lane) && rlane === String(scope.lane);

    return !r.shard || r.shard === String(scope.shard ?? "");
  }
}
