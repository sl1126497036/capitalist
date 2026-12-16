/**
 * 模型回退：连续失败后按策略切换至下一个候选模型。
 */

import {ClockUtils} from "../../../kernel/util/ClockUtils";
import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {PrerequisitesRules} from "../../../model/rules/PrerequisitesRules";
import {DispatchPatchModel} from "../../../model/dispatch/DispatchPatchModel";
import {TextUtils} from "../../../kernel/util/TextUtils";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {DirectivesService} from "../DirectivesService";
import {TakeoverModel} from "../../../model/dispatch/TakeoverModel";
import {NewDispatchModel} from "../../../model/dispatch/NewDispatchModel";
import type {Policy} from "../../../model/policy/PolicyModel";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {WorkersModel, WORKER_STATUS} from "../../../model/record/WorkersModel";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {DispatchWriteModel} from "../../../model/dispatch/DispatchWriteModel";
import type {WorkerHost} from "../../worker/WorkerHandle";
import {Lang} from "../../../kernel/Lang";
import {PauseModel} from "../../../model/record/PauseModel";
import {SupervisorContextService} from "../../context/SupervisorContextService";
import {ReloadCompareService} from "../../context/ReloadCompareService";
import {ReloadGuardService} from "../../context/ReloadGuardService";
import {LoopIdsService} from "../actions/shared/LoopIdsService";
import {ActionLogService} from "../actions/shared/ActionLogService";
import type {DispatchEx, WorkerSpawnOpts} from "../actions/Types";
import type {TickPhase, TickContext, TickOutcome} from "./Types";
import {DispatchTitleRules} from "../../../domain/dispatch/DispatchTitleRules";

export class RecoverPhase {
  private static instance: RecoverPhase | null = null;

  static of(): RecoverPhase {
    return (RecoverPhase.instance ??= new RecoverPhase());
  }

  static readonly entry: TickPhase = {name: "recover", run: (ctx) => RecoverPhase.of().run(ctx)};

  async run(ctx: TickContext): Promise<TickOutcome> {
    const rt = ctx.rt;
    // 暂停时不派发新派单；心跳、判定失败回收与已完成派单的结算照常。停派原因由状态行说明。
    const pause = PauseModel.of().readPause(rt.root);
    ctx.pause = pause;

    // 模型启动失败回退会补开新派单，暂停期间一并停止。
    if (!pause) RecoverPhase.of().handleModelFallback(rt.root, ctx.policy, rt.chosenHost, rt.wopts, rt.detail);
    // 复验派单须先入队，排在本轮调度的 step 之前，使进行中状态阻止完成判定。
    // 守卫文件被外部改动时按 mtime 记录并播报。
    if (!pause) {
      const cc = ReloadGuardService.of().notePolicyChange(rt.root);
      if (cc) {
        rt.detail(
          Lang.of().t(
            `[supervisor] guard file changed (${ClockUtils.dateTimeOf(cc.from).slice(0, 16)} -> ${ClockUtils.dateTimeOf(cc.to).slice(0, 16)})` +
            `${cc.gap_hours === null ? "" : `, ${cc.gap_hours}h apart`}; reloaded with the new content`,
            `[监工] 守卫文件已更新（${ClockUtils.dateTimeOf(cc.from).slice(0, 16)} -> ${ClockUtils.dateTimeOf(cc.to).slice(0, 16)}` +
            `${cc.gap_hours === null ? "" : `，间隔 ${cc.gap_hours} 小时`}），已按新内容重读`,
          ),
        );
        LedgerModel.of().recordEvent(rt.root, "policy_changed", {from: cc.from, to: cc.to, gap_hours: cc.gap_hours});
      }
    }
    if (!pause) ReloadCompareService.of().applyResumePlan(rt.root, rt.detail);
    /*
     * 上下文占比达阈值时自动重载，复用 capitalist reload 链路；暂停期间不触发。
     * 未完成条目按快照记录的原始下发顺序恢复，不按任务编号排序（编号仅表示身份，不表示次序）。
     */
    if (!pause) {
      const ctxCheck = SupervisorContextService.of().shouldAutoReload(rt.root);
      if (ctxCheck.hit) {
        rt.detail(`[监工] 对话上下文超限，自动重载：${ctxCheck.reason}`);
        try {
          // holdSec 须覆盖看板轮询周期与接口缓存时长，否则“重载中”状态不可见。
          const summary = await SupervisorContextService.of().beginReload(rt.root, ctx.policy, {
            holdSec: 3,
            out: rt.detail,
            trigger: "context_overflow",
          });
          LedgerModel.of().recordEvent(rt.root, "supervisor_reload_auto", {
            gen: summary.gen,
            trigger: "context_overflow",
            reason: ctxCheck.reason,
            reverify: summary.reverify,
            pending: summary.pending,
          });
          rt.detail(
            Lang.of().t(
              `[supervisor] auto reload finished (gen ${summary.gen}); scheduling continues in the original order`,
              `[监工] 自动重载完成 gen ${summary.gen}：调度按原始下发顺序继续`,
            ),
          );
        } catch (err) {
          rt.detail(
            Lang.of().t(
              `[supervisor] auto reload failed (will retry next tick): ${TextUtils.errText(err)}`,
              `[监工] 自动重载失败（下一轮重试）：${TextUtils.errText(err)}`,
            ),
          );
        }
      }
    }
    return {kind: "next"};
  }

  handleModelFallback(
    root: string,
    policy: Policy,
    _host: WorkerHost,
    _wopts: WorkerSpawnOpts,
    out: (s: string) => void,
  ): void {
    const heldScope = TakeoverModel.of().activeTakeover(root);
    for (const w of WorkersModel.of().listWorkers(root)) {
      if (w.status !== WORKER_STATUS.failed) continue;
      const ds = DispatchReadsModel.of().readDispatches(root).filter((x) => x.id === w.dispatch);
      const d = ds[ds.length - 1];
      if (!d) continue;
      const ex = d as DispatchEx;
      if (!ex.model_fallback || ex.model_fallback_used) continue;
      // 分片已被人工持有时，换模型重试同属自动重派，故不在此范围内执行。
      if (heldScope.all || (d.shard && heldScope.shards.includes(d.shard))) continue;

      DispatchPatchModel.of().patchDispatch(root, d.id, {model_fallback_used: true} as Partial<DispatchEx>);
      LedgerModel.of().recordEvent(root, "model_fallback", {
        dispatch: d.id,
        worker: w.id,
        from_model: ex.model ?? "",
        to_model: ex.model_fallback,
        shard: d.shard ?? "",
      });
      ActionLogService.of().detail(`[监工] 模型 ${ex.model ?? "（宿主默认）"} 启动即失败，回退到 ${ex.model_fallback} 重试一次（派单 ${d.id}）`);

      const fb = ex.model_fallback;
      const issued = LoopIdsService.of().issueDispatchId(root, d.id);
      if (!issued.id) {
        ActionLogService.of().detail(`[监工] 换模型重试未执行（${d.id}）：${issued.error?.message ?? "取号锁被占用"}`);
        continue;
      }
      const nid = issued.id;
      const taken = DirectivesService.of().claimDirectives(root, {
        shard: d.shard ?? "",
        dispatchId: nid,
        lane: DirectiveRefRules.of().laneKeyOf({shard: d.shard, lineage: PrerequisitesRules.of().lineageOf(d)}),
      });
      // 换模型重试沿用原派单正文：验收清单已叠加在快照中，重复叠加会让清单出现两次。
      const action = DirectivesModel.of().spliceDirectives(d.action, taken);
      const nd = NewDispatchModel.of().composeDispatch({
        id: nid,
        shard: d.shard,
        // 换模型重试沿用原派单标题；原派单无标题时按统一取值链补齐。
        title: DispatchTitleRules.of().titleOf({title: ex.title, shard: d.shard, action}),
        action,
        source: "requeue",
        model: fb,
      });
      NewDispatchModel.of().commitDispatch(root, nd);
      LedgerModel.of().recordEvent(root, "dispatch_open", {
        dispatch: nd.id,
        shard: nd.shard ?? "",
        action: nd.action,
        source: "requeue",
        model: fb,
        note: "model_fallback",
      });
    }
  }

  /**
   * T11：暂停读取与恢复动作。
   *
   * 暂停时不派发新派单；模型回退、恢复计划与上下文超限重载均在本轮 step 之前处理，
   * 使复验派单与回退派单先入队，进行中状态阻止完成判定。
   */
}
