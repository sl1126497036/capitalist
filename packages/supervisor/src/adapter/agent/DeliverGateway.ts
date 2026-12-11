/** 派单投递：执行期用户追加的内容由本服务认领并送达（读派单记录、按上限取一条、以结构化拒绝拦下本次工具调用，让追加内容先于后续执行送达模型）。
 *  与 `TriageService` 的分工：“判出了什么”由该服务判定，本服务确定派单归属与送达内容；只取任务根，不取策略与权限模式。 */

import {DirectiveRefRules} from "../../model/rules/DirectiveRefRules";
import type {HookDecision, HookFacet, UnifiedEvent} from "./ContractGateway";
import type {HookPorts} from "./Ports";
import {DirectivesModel, type Directive} from "../../model/dispatch/DirectivesModel";
import {DispatchReadsModel} from "../../model/record/DispatchReadsModel";


// 投递需要的最小环境。
export interface DeliverDeps {
  hook: HookFacet;
  event: UnifiedEvent;
  // 任务根。投递只读取该目录下的派单记录与指令记录。
  root: string;
  // 记一条 `direct_deliver` 事件。由组装层绑定记账函数，投递层不直接写记录。
  note: (extra: Record<string, unknown>) => void;
}

export class DeliverGateway {
  private static instance: DeliverGateway | null = null;

  static of(): DeliverGateway {
    return (DeliverGateway.instance ??= new DeliverGateway());
  }

  // 当前工作进程 id。空串表示不在派单里，投递不生效。
  workerId(): string {
    return process.env.CAPITALIST_WORKER_ID ?? "";
  }

  deliverPendingDirectives(deps: DeliverDeps, ports: HookPorts): HookDecision | null {
    const {hook, event, root, note} = deps;
    const dispatchId = process.env.CAPITALIST_DISPATCH_ID ?? "";
    if (!this.workerId() || !dispatchId) return null;

    const d = DispatchReadsModel.of().readDispatches(root).find((x) => x.id === dispatchId);
    if (!d) return null;

    let taken: Directive[] = [];
    try {
      taken = ports.claimDirectives(root, {
        shard: d.shard ?? "",
        dispatchId,
        lineage: d.lineage ?? dispatchId,
        workerId: this.workerId(),
        // 会话键：用户在看板某条会话里追加的内容落在对应键上，不是派单 id，也不是 worker id。
        lane: DirectiveRefRules.of().laneKeyOf(d as { shard?: string | null; lineage?: string; id?: string }),
        via: "hook",
        /*
         * 一次只领一条：这条通道一次只向模型投递一条（下面 `taken[0]`）。一次领取多条会
         * 导致后续消息被标记为已送达却未实际送达，队列中无法再找回。剩余消息在下次工具调用继续送达。
         */
        limit: 1,
      });
    } catch {
      return null; // 送达失败不拦工具调用，下一轮重试
    }
    const rec = taken[0];
    if (!rec) return null;
    // 技能在记录中只保存名称，不保存路径：技能安装位置随宿主与版本变化，把路径写入记录会让旧记录失效；
    // 送达时由端口按名称解析成实际路径，解析不到时由端口写明缺失项。
    const skills = Array.isArray(rec.skills) ? rec.skills.map((s) => String(s ?? "").trim()).filter(Boolean) : [];

    note({text: rec.text.slice(0, 400), via: "hook"});
    return hook.deny(
      [
        `【用户追加 · 派单 ${dispatchId}】执行期间收到用户追加的内容，本次工具调用已拦截，以便先送达追加内容。`,
        `编号：${DirectiveRefRules.of().directiveShortRef(rec)}`,
        "先判断是否属于本派单要求，再按结论处理：",
        "  是 -> 按下面的内容调整做法（与原要求冲突时以追加内容为准），随后继续原任务；",
        "  不是 -> 不调整本派单做法，但收尾时须将该编号标注为 not_mine，并说明其归属任务。",
        `回报方式：capitalist report … --outcome "${DirectiveRefRules.of().directiveShortRef(rec)}=done"` +
        "（也可 not_mine / blocked，多条用分号隔开）。未给出结论的本派单无法通过收工闸。",
        "暂停的调用仍需执行时重新发起。",
        "",
        skills.length > 0 ? rec.text + ports.skillSuffixOf(root, skills) : rec.text,
      ].join("\n"),
      event.point,
      event.sessionId,
    );
  }
}
