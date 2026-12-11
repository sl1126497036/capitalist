/** T8：守卫热加载。每轮重读，按 mtime 与哈希判断变化；解析失败时沿用上一份可用守卫，且同一错误仅上报一次，
 *  首读失败按启动失败退出（退出码 1）。 */

import {TextUtils} from "../../../kernel/util/TextUtils";
import {Lang} from "../../../kernel/Lang";
import {LedgerModel} from "../../../model/record/LedgerModel";
import {type Policy, PolicyModel} from "../../../model/policy/PolicyModel";
import {PolicyReloadService} from "../../context/PolicyReloadService";
import {HostPaths} from "../../../adapter/agent/HostPaths";
import type {TickPhase, TickContext, TickOutcome} from "./Types";

export class PolicyPhase {
  private static instance: PolicyPhase | null = null;

  static of(): PolicyPhase {
    return (PolicyPhase.instance ??= new PolicyPhase());
  }

  static readonly entry: TickPhase = {name: "policy", run: (ctx) => PolicyPhase.of().run(ctx)};

  run(ctx: TickContext): Promise<TickOutcome> | TickOutcome {
    const rt = ctx.rt;
    const state = ctx.state;
    // T5 已保证 state 非空；`policy` 只做守卫读取，不重复判定状态。
    if (!state) return {kind: "next"};
    let reloaded;
    try {
      reloaded = PolicyReloadService.of().reloadPolicy(state.policy, HostPaths.of().skillDirs(), rt.hot ?? undefined, state.policy_path);
    } catch (e) {
      rt.out(Lang.of().t(`[supervisor] failed to read the guard: ${TextUtils.errText(e)}`, `[监工] 守卫首读失败：${TextUtils.errText(e)}`));
      return {kind: "stop", code: 1};
    }

    let activePolicy: Policy = reloaded.policy;

    if (reloaded.error) {
      // 解析失败时沿用上一份可用守卫；同一错误仅在首次出现时上报。
      if (reloaded.error !== rt.lastPolicyError) {
        rt.lastPolicyError = reloaded.error;
        LedgerModel.of().recordEvent(rt.root, "policy_error", {error: reloaded.error, kept: reloaded.policy.name});
        rt.detail(
          Lang.of().t(
            `[supervisor] failed to parse the guard; keeping the last usable one: ${reloaded.error}`,
            `[监工] 守卫解析失败，沿用上一份可用守卫：${reloaded.error}`,
          ),
        );
      }
      if (!rt.hot) rt.hot = {file: reloaded.file, mtimeMs: reloaded.mtimeMs, hash: reloaded.hash, policy: activePolicy};
    } else if (reloaded.changed) {
      rt.lastPolicyError = null;
      if (rt.hot) {
        const prevData = rt.hot.policy.data;
        const nextData = reloaded.policy.data;
        // 守卫文件变更直接采用；红线被放宽时仅记录而不拦截，因为放宽边界属于操作者的显式决定。
        const weakened = PolicyModel.of().weakenedRedlines(prevData, nextData);
        LedgerModel.of().recordEvent(rt.root, "policy_change", {
          reason: "守卫文件已修改",
          weakened,
        });
        PolicyModel.of().savePrevPolicy(rt.root, prevData); // 保留上一版供回滚
        LedgerModel.of().recordEvent(rt.root, "policy_reload", {
          file: reloaded.file,
          redlines: reloaded.next?.redlineCount,
        });
        rt.detail(`[监工] 守卫文件热加载：${reloaded.file}`);
        if (weakened.length > 0) {
          rt.detail(`[监工]   红线被放宽：${weakened.join("、")}。仅当操作者主动放宽时方可接受。`);
        }
        rt.hot = {file: reloaded.file, mtimeMs: reloaded.mtimeMs, hash: reloaded.hash, policy: reloaded.policy};
        rt.rec = {...rt.rec, policy: reloaded.policy.name};
        activePolicy = reloaded.policy;
        // 连续三轮调度内变更超过三次时提示守卫文件不稳定。
        rt.recentChangeTicks.push(rt.rec.ticks);
        rt.recentChangeTicks = rt.recentChangeTicks.filter((t) => rt.rec.ticks - t <= 3);
        if (rt.recentChangeTicks.length > 3) {
          LedgerModel.of().recordEvent(rt.root, "policy_unstable", {changes_in_3_ticks: rt.recentChangeTicks.length});
          rt.detail(
            Lang.of().t(
              "[supervisor] more than 3 changes within 3 ticks; the guard file may be unstable",
              "[监工] 连续 3 轮调度内变更超过 3 次，守卫文件可能不稳定",
            ),
          );
        }
      } else {
        // 首次读取无上一版可比，直接采用并记录 policy_reload。
        LedgerModel.of().recordEvent(rt.root, "policy_reload", {
          file: reloaded.file,
          redlines: reloaded.next?.redlineCount,
        });
        rt.detail(`[监工] 守卫文件热加载：${reloaded.file}`);
        rt.hot = {file: reloaded.file, mtimeMs: reloaded.mtimeMs, hash: reloaded.hash, policy: reloaded.policy};
        rt.rec = {...rt.rec, policy: reloaded.policy.name};
      }
    }

    ctx.policy = activePolicy;
    return {kind: "next"};
  }
}
