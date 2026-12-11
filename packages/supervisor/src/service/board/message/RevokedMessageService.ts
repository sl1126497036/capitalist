// 撤回标记回填：将“已撤回”标注到对应的用户消息上。撤回按消息号发起，而指令行的编号可能是
// 监工转发时另起的（`S2W`），气泡挂在用户消息（`msg_id`）上；只标指令行，界面看不到。

import {DirectService, type SupervisorDirective} from "../../channel/DirectService";
import type {Dispatch} from "../../../model/record/DispatchReadsModel";
import {RevokeRules} from "../../../model/rules/RevokeRules";
import type {ThreadMessage} from "./MessageSnapshotService";


export class RevokedMessageService {
  private static instance: RevokedMessageService | null = null;

  static of(): RevokedMessageService {
    return (RevokedMessageService.instance ??= new RevokedMessageService());
  }

  apply(root: string, msgs: ThreadMessage[], rows: SupervisorDirective[], dispatches: readonly Dispatch[]): void {
    const revoked = DirectService.of().revokedMessageIds(root);
    const status = new Map(dispatches.map((d) => [String(d.id ?? ""), String(d.status ?? "")]));
    // 已经建出派单的消息：撤回会取消对应派单，确认文案要提前说清。
    const dispatched = new Set<string>();
    // 每条消息带出的指令：撤回入口按指令判定，一个消息号可能派生出多条。
    const byMsg = new Map<string, SupervisorDirective[]>();
    for (const r of rows) {
      const key = String(r.msg_id ?? "").trim() || String(r.id ?? "");
      if (!key) continue;
      if (String(r.result?.dispatch ?? "").trim()) dispatched.add(key);
      if (r.revoked_at) revoked.add(key);
      const list = byMsg.get(key) ?? [];
      list.push(r);
      byMsg.set(key, list);
    }
    for (const m of msgs) {
      const id = String(m.id ?? "");
      /*
       * 撤回只给派单类消息：控制类指令（暂停、恢复、追加）执行即生效，对话消息也无派单可撤；
       * 派单收尾之后不可撤回，入口一并关闭。
       */
      if (m.role === "user" && RevokeRules.of().canRevokeOf(byMsg.get(id) ?? [], status)) m.revocable = true;
      if (dispatched.has(id)) m.dispatched = true;
      if (!revoked.has(id)) continue;
      m.status = "revoked";
      m.revoked = true;
    }
  }
}
