/**
 * 撤回状态的消息层投影：把撤回墓碑与指令状态落到消息视图上。
 *
 * - 已撤回的消息标 `revoked`，正文保留（历史不删改），由界面显示“已撤回”尾标；
 * - 仍可撤回的消息标 `revocable` 与 `revoke_scope`，界面据此显示撤回入口和影响说明；
 * - 对话轮次尚未结算的消息按“可能派单”处理：监工还在思考时也允许撤回，结算为纯对话或
 *   派单到终态后入口消失。
 *
 * 撤回标记同时供上下文组装使用（见 ReloadCompareService），避免已撤回诉求被当成正常任务续跑。
 */

import {DirectService} from "../../channel/DirectService";
import {REVOKE_IN_FLIGHT_TTL_MS, RevokeRules, type RevokableDirective, type RevokeScope} from "../../../model/rules/RevokeRules";


// 消息视图的最小结构：调用方传入完整消息数组，本服务只写撤回相关字段。
// 用可选字段约束而非索引签名，避免要求各调用方的具体消息类型补索引签名。
export interface RevocableMessage {
  id?: unknown;
  role?: unknown;
  status?: string;
  revoked?: boolean;
  revocable?: boolean;
  dispatched?: boolean;
  revoke_scope?: RevokeScope;
}

// 事件行的最小结构：只取消息号、事件名与时间。
export interface RevokeEventRow {
  event?: unknown;
  kind?: unknown;
  msg_id?: unknown;
  at?: unknown;
  [key: string]: unknown;
}

export class RevokedMessageService {
  private static instance: RevokedMessageService | null = null;

  static of(): RevokedMessageService {
    return (RevokedMessageService.instance ??= new RevokedMessageService());
  }

  /**
   * 就地补充消息的撤回状态。
   *
   * @param root 任务根
   * @param msgs 消息视图数组（会被修改并返回）
   * @param rows 监工指令记录
   * @param dispatches 派单记录，用于判定派单是否仍在执行
   * @param events 账本事件，用于识别“消息已发出但本轮尚未结算”的进行中窗口；
   *               不传时只按指令记录判定（旧调用与单元测试的行为）。
   */
  apply<T extends RevocableMessage>(
    root: string,
    msgs: T[],
    rows: readonly RevokableDirective[],
    dispatches: ReadonlyArray<{ id?: unknown; status?: unknown }>,
    events?: readonly RevokeEventRow[],
  ): T[] {
    const revoked = DirectService.of().revokedMessageIds(root);
    const status = new Map<string, string>(
      dispatches.map((d) => [String(d.id), String(d.status ?? "")]),
    );
    const byMsg = new Map<string, RevokableDirective[]>();
    for (const r of rows) {
      const key = String(r.msg_id || r.id || "");
      if (!key) continue;
      const list = byMsg.get(key);
      if (list) list.push(r);
      else byMsg.set(key, [r]);
    }

    // 对话轮次状态：ask 已落盘、尚未写 chat_settled，且未超过异常中断的时效上限。
    const askedAt = new Map<string, number>();
    const settled = new Set<string>();
    for (const e of events ?? []) {
      const id = String(e.msg_id ?? "");
      if (!id) continue;
      const name = String(e.event ?? e.kind ?? "");
      if (name === "supervisor_chat_ask") {
        if (!askedAt.has(id)) askedAt.set(id, Date.parse(String(e.at ?? "")) || 0);
      } else if (name === "chat_settled") {
        settled.add(id);
      }
    }
    const inFlightOf = (id: string): boolean => {
      if (settled.has(id)) return false;
      const ts = askedAt.get(id);
      if (ts === undefined) return false;
      // 时间解析失败（ts=0）时不给予进行中窗口，避免异常记录永久显示撤回入口。
      return ts > 0 && Date.now() - ts < REVOKE_IN_FLIGHT_TTL_MS;
    };

    for (const m of msgs) {
      const id = String(m.id ?? "");
      if (!id) continue;
      const mine = byMsg.get(id) ?? [];
      if (mine.some((r) => RevokeRules.of().dispatchOf(r))) m.dispatched = true;

      if (revoked.has(id) || mine.some((r) => r.revoked_at)) {
        m.status = "revoked";
        m.revoked = true;
        m.revocable = false;
        delete m.revoke_scope;
        continue;
      }

      const inFlight = m.role === "user" && inFlightOf(id);
      if (m.role === "user" && RevokeRules.of().canRevokeOf(mine, status, inFlight)) {
        m.revocable = true;
        const scope = RevokeRules.of().scopeOf(mine, status);
        // 尚无指令但对话轮次进行中：撤回只能阻止后续派单，按“未派单”说明。
        m.revoke_scope = scope || (inFlight ? "pending" : "");
      }
    }
    return msgs;
  }
}
