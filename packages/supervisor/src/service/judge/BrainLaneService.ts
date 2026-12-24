/**
 * 判定会话按代轮换，占用超阈值即更换并写 `context_compacted` 事件。
 * 更换后的首轮附上上一代最近的判定结论，使新会话无需重建上下文。
 */

import {mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";


import {ClockUtils} from "../../kernel/util/ClockUtils";
import {FoldService} from "../context/FoldService";
import {Limits, LIMITS as GUARD_LIMITS} from "../../model/guard/Limits";
import {LedgerModel} from "../../model/record/LedgerModel";
import {brain as brainLoc, ledger as ledgerLoc} from "../../model/record/PathLayoutModel";
import {TailUtils} from "../../kernel/util/TailUtils";
import {SupervisorContextService} from "../context/SupervisorContextService";


// 一条会话（调度层）。

// 本文件的阈值。窗口与换代比例统一在 model/guard/Limits 维护，此处只留调度层专属兜底与取样参数。
const LIMITS = Object.freeze({
  // 宿主不提供占用估算时，按已判轮数强制换代的上限。
  maxTurnsUnknown: 15,
  // 记录尾部窗口（字节）：仅查找最近的判定结论，不全量解析。
  verdictTailBytes: 256_000,
});


interface LaneState {
  base: string;
  current: string;
  gen: number;
  // 本代已判轮数；占用估算不可用时作为换代判据。
  turns: number;
  at: string;
  // 已下发的规范版本；与本文件的 `SPEC_VERSION` 不同即重发首轮规范。
  spec?: number;
}


/**
 * 提示词规范版本。规范仅在首轮下发，旧会话不了解新增的 `TITLE` 行这类规则；
 * 改规范时递增此值，下一次判定按首轮重发，会话与上下文均保留。
 * v3：明确 WHY 为每个动作的必填行，无参数动作也不得把理由写成无标记正文。
 * v4：判定要求重写验收核对与核查尺度，任务说明规范恢复先读材料、依赖归属与语言边界并拆条；
 *     重发规范时声明以本轮为准（会话历史仍保留旧版规则）。
 * v5：任务说明规范复查定稿：澄清动作改为“先提问或弃权”，移除误混入的调度层动作规则，
 *     附件改为写明可读取位置，去重对话层重复规则；因 v4 中间态可能已落 lane，升 5 强制重发最终规范。
 */
const SPEC_VERSION = 5;


// 当前代的会话 id 与首轮上下文。
export interface BrainLane {
  id: string;
  gen: number;
  // 本轮尚未发送当前规范：首次会话或规范版本升级后的首轮需发送完整规范。
  fresh: boolean;
  // 本轮刚完成换代（含首次换代到新代）：需附带上一代结论摘要；同代规范重发不附带。
  rotated: boolean;
}

export class BrainLaneService {
  private static instance: BrainLaneService | null = null;

  static of(): BrainLaneService {
    return (BrainLaneService.instance ??= new BrainLaneService());
  }

  // 换代线（token）：CAPITALIST_BRAIN_CTX_CAP 是临时调试覆盖，仅接受不低于 50k 的有限值，避免误填 0 导致每轮换代；
  // 未设置或非法时与监工对话 turn_cap 共用 supervisor 窗口 × 统一比例（默认 480k），看板不单独为调度层配置窗口。
  private capOf(root: string): number {
    const n = Number(process.env.CAPITALIST_BRAIN_CTX_CAP ?? "");
    if (Number.isFinite(n) && n >= 50_000) return Math.round(n);
    const ctxWindow = Limits.of().readCtxWindow(root, "supervisor");
    return Math.floor(ctxWindow * GUARD_LIMITS.turnCapRatio);
  }

  private laneDir(root: string): string {
    return brainLoc.dir(root);
  }

  private lanePath(root: string, base: string): string {
    const safe = String(base || "brain").replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 64);
    return join(BrainLaneService.of().laneDir(root), `${safe}.json`);
  }

  private readLane(root: string, base: string): LaneState | null {
    try {
      const st = JSON.parse(readFileSync(BrainLaneService.of().lanePath(root, base), "utf8")) as LaneState;
      if (!st || typeof st.base !== "string" || typeof st.current !== "string") return null;
      return {
        base: st.base,
        current: st.current,
        gen: Number.isFinite(Number(st.gen)) ? Number(st.gen) : 0,
        turns: Number.isFinite(Number(st.turns)) ? Number(st.turns) : 0,
        at: String(st.at ?? ""),
        spec: Number.isFinite(Number(st.spec)) ? Number(st.spec) : 1,
      };
    } catch {
      return null;
    }
  }

  private writeLane(root: string, st: LaneState): void {
    try {
      mkdirSync(BrainLaneService.of().laneDir(root), {recursive: true});
      writeFileSync(BrainLaneService.of().lanePath(root, st.base), JSON.stringify(st, null, 1));
    } catch {
      // 写入失败按首次处理，下一轮将重发首轮规范。
    }
  }

  /**
   * 判定池并发最多 2；并发写入会话文件失败时不重试，两条判定共用同一会话，下一轮按实际占用重新判定。
   */
  brainSessionOf(root: string, base: string): BrainLane {
    const name = String(base || "capitalist-brain").trim() || "capitalist-brain";
    const st = BrainLaneService.of().readLane(root, name);
    if (!st) {
      // 首次建档即计入一轮；`fresh` 仅表示本代尚未判定。
      BrainLaneService.of().writeLane(root, {
        base: name,
        current: name,
        gen: 0,
        turns: 1,
        at: new Date().toISOString(),
        spec: SPEC_VERSION,
      });
      return {id: name, gen: 0, fresh: true, rotated: false};
    }

    const used = SupervisorContextService.of().estimateSessionContextTokens(st.current);
    const cap = BrainLaneService.of().capOf(root);
    const tooFull = used !== null ? used >= cap : st.turns >= LIMITS.maxTurnsUnknown;
    // 规范改过之后，旧会话也要按首轮重发一次，否则新规则仅在换代时才生效。
    const specStale = Number(st.spec ?? 1) !== SPEC_VERSION;

    if (!tooFull) {
      BrainLaneService.of().writeLane(root, {
        ...st,
        turns: st.turns + 1,
        at: new Date().toISOString(),
        spec: SPEC_VERSION,
      });
      return {id: st.current, gen: st.gen, fresh: st.turns === 0 || specStale, rotated: false};
    }

    const gen = st.gen + 1;
    const current = `${name}-g${gen}`;
    BrainLaneService.of().writeLane(root, {
      base: name,
      current,
      gen,
      // 本次调用即新代首轮：与首次建档一致按 1 轮计，下一轮不再重复发送完整规范与上一代摘要。
      turns: 1,
      at: new Date().toISOString(),
      spec: SPEC_VERSION,
    });
    LedgerModel.of().recordEvent(root, "context_compacted", {
      scope: "brain",
      lane: name,
      session: st.current,
      next_session: current,
      before_used: used,
      after_used: null,
      limit: cap,
      source: "turn_cap",
      trigger: "brain_cap",
      gen_from: st.gen,
      gen_to: gen,
    });
    // 先换代后折叠：失败只记事件，新会话照常可用。
    new FoldService(root).foldLane(name, st.gen, "brain_cap");
    return {id: current, gen, fresh: true, rotated: true};
  }

  /**
   * 上一代最近的判定结论，逐条返回。
   * 仅取结论与简要理由，不带完整事实，避免换代后上下文重新膨胀。
   */
  recentVerdicts(root: string, max = 6): string[] {
    const rows = TailUtils.of().tailJsonRows(ledgerLoc.events(root), Number.POSITIVE_INFINITY, LIMITS.verdictTailBytes);
    const out: string[] = [];
    for (let i = rows.length - 1; i >= 0 && out.length < max; i -= 1) {
      const o = rows[i]!;
      const name = String(o.event ?? o.kind ?? "");
      const decision = String(o.decision ?? "").trim();
      const why = String(o.why ?? "").replace(/\s+/g, " ").slice(0, 70);
      const at = ClockUtils.hhmmOf(o.at);
      if (name === "mq_triage" && decision) {
        out.push(`- ${at} 判 ${String(o.kind ?? "申报")} -> ${decision}${why ? `：${why}` : ""}`);
        continue;
      }
      if (name === "retry_allowed" || name === "retry_refused" || name === "retry_held") {
        const label = name === "retry_allowed" ? "可以重试" : name === "retry_refused" ? "不再重试" : "暂不重派";
        out.push(`- ${at} 重派 -> ${label}${why ? `：${why}` : ""}`);
      }
    }
    return out.reverse();
  }
}
