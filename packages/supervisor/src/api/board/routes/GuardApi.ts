/** 权限申请接口：按 `escalated` / `pending` 分两组给出待裁决项，裁决编排在 `service/guard/decision`。
 *  只对本机开放（由路由表声明）——裁决等于批准一次越界操作，远端不能代替；本文件不写状态码、不写记录。 */

import type {RouteDef} from "../RouteDef";
import {GUARD_STATUS, GuardRequestsModel, type GuardRequest} from "../../../model/guard/GuardRequestsModel";
import {GuardDecisionService} from "../../../service/guard/GuardDecisionService";
import {GuardLifecycleService} from "../../../service/guard/GuardLifecycleService";
import {ThreadNoService} from "../../../service/usage/ThreadNoService";
import {MessageRenderService} from "../../../service/board/message/MessageRenderService";
import {type BoardCtx} from "../../../service/board/BoardTypes";
import {BoardHttp} from "../BoardHttp";

export class GuardApi {
  private static instance: GuardApi | null = null;

  static of(): GuardApi {
    return (GuardApi.instance ??= new GuardApi());
  }

  /**
   * 对外视图。仅保留判定所需信息，命令截断到 400 字。
   *
   * 权限申请文本由工作进程填写，理由常包含工作进程读取过的路径（`workers/6-P1/brief.md`），
   * 路径数组字段也按同样规则处理。两类字段统一经 {@link maskBoardText} 改写，与会话消息规则一致：
   * 进程号不在界面展示，派单号按界面规则补充 `#` 前缀。
   */
  private view(rec: GuardRequest, nos?: Map<string, string>): Record<string, unknown> {
    const text = (v: unknown): string => MessageRenderService.of().maskBoardText(String(v ?? ""), nos);
    const paths = Array.isArray(rec.paths) ? rec.paths.map((p) => text(p)) : [];
    return {
      id: rec.id,
      kind: rec.kind,
      action: rec.action,
      tool: rec.tool,
      paths,
      command: text(rec.command),
      reason: text(rec.reason),
      worker: rec.worker,
      dispatch: rec.dispatch,
      status: rec.status,
      why: text(rec.why),
      alternative: text(rec.alternative),
      at: rec.at,
    };
  }

  handleGuard(ctx: BoardCtx): void {
    const rows = GuardRequestsModel.of().readGuardRequests(ctx.opts.root);
    const nos = ThreadNoService.of().dispatchNoTable(ctx.opts.root);
    BoardHttp.of().sendJson(ctx, {
      // 已补充理由、等待监工处理。无理由的申请不显示：用户缺少判断依据。
      pending: rows.filter((r) => r.status === GUARD_STATUS.open && r.reason.trim() !== "").map((r) => GuardApi.of().view(r, nos)),
      // 监工无法判定，等待用户裁决。只下发仍有对象的申请，已取消或清空任务的作废申请不再弹窗。
      escalated: GuardLifecycleService.of().activeEscalated(ctx.opts.root).map((r) => GuardApi.of().view(r, nos)),
    });
  }

  // 任务号统一为不带前导零的数字串：界面任务号补零显示（如 `#04`），记录前缀为不补零的 `4-`。
  private bareTaskNo(v: unknown): string {
    const s = String(v ?? "").trim();
    if (!/^\d+$/.test(s)) return "";
    return String(Number(s));
  }

  // 权限记录归属的任务号：派单号前缀是任务号，缺失时依次退回 worker 与申请编号前缀。
  private taskNoOf(rec: GuardRequest): string {
    const dispatch = /^(\d+)-/.exec(String(rec.dispatch || ""))?.[1];
    if (dispatch) return GuardApi.of().bareTaskNo(dispatch);
    const worker = /^(\d+)-P\d+(?:-|$)/.exec(String(rec.worker || ""))?.[1];
    if (worker) return GuardApi.of().bareTaskNo(worker);
    return GuardApi.of().bareTaskNo(/^(\d+)-[GS]-/.exec(String(rec.id || ""))?.[1]);
  }

  /**
   * 全部权限记录，供看板“权限记录”查看历史裁决明细。
   *
   * 与待裁决列表分开：历史记录仅在用户打开权限记录时读取，避免轮询反复下发全部记录；
   * 按最近发生时间倒序，已裁决取裁决时间，未裁决取申请时间；带 `task` 时仅返回归属该任务号的记录。
   */
  handleGuardHistory(ctx: BoardCtx): void {
    const rawTask = BoardHttp.of().queryText(ctx, "task");
    const task = GuardApi.of().bareTaskNo(rawTask);
    const rows = GuardRequestsModel.of().readGuardRequests(ctx.opts.root).filter((r) => !rawTask || (task !== "" && GuardApi.of().taskNoOf(r) === task));
    const nos = ThreadNoService.of().dispatchNoTable(ctx.opts.root);
    const atOf = (r: GuardRequest): number => Number(r.decidedTs || r.atTs || 0);
    const records = rows
      .slice()
      .sort((a, b) => atOf(b) - atOf(a))
      .map((r) => {
        const closedOpen = r.status === GUARD_STATUS.open && GuardLifecycleService.of().closedDispatch(ctx.opts.root, r.dispatch);
        // 越界与删除申请须先补理由；未补理由的 open 申请不会进入裁决，按已作废状态展示，避免被误认为仍在处理中。
        const unreasonedOpen =
          r.status === GUARD_STATUS.open &&
          (r.kind === "outside" || r.kind === "delete") &&
          !String(r.reason || "").trim();
        const view = GuardApi.of().view(r, nos);
        if (unreasonedOpen && !closedOpen) {
          view.status = GUARD_STATUS.void;
          view.why = "未提交理由，申请已作废";
        }
        return {
          ...view,
          status: closedOpen || unreasonedOpen ? GUARD_STATUS.void : r.status,
          by: r.by,
          decidedTs: r.decidedTs,
          scope: r.scope,
          used: r.used,
        };
      });
    BoardHttp.of().sendJson(ctx, {records});
  }

  // 用户裁决：批准仅对本次动作有效，与监工批准具有同等效力。
  handleGuardDecision(ctx: BoardCtx): void {
    const body = (ctx.body ?? {}) as { id?: string; verdict?: string; why?: string; alternative?: string };
    BoardHttp.of().sendJson(ctx, {ok: true, ...GuardDecisionService.of().decideAsUser(ctx.opts.root, body)});
  }
}


// 路由表项：路径与准入条件集中在文件末尾，分发表的顺序由 http.ts 的 boardRoutes 决定。
export const handleGuardRoute: RouteDef = {
  path: "/api/guard",
  exact: true,
  method: "GET",
  localOnly: "all",
  handler: GuardApi.of().handleGuard
};

export const handleGuardHistoryRoute: RouteDef = {
  path: "/api/guard/history",
  exact: true,
  method: "GET",
  localOnly: "all",
  handler: GuardApi.of().handleGuardHistory
};

export const handleGuardDecisionRoute: RouteDef = {
  path: "/api/guard/decision",
  exact: true,
  method: "POST",
  localOnly: "all",
  body: "prose",
  empty: "reject",
  handler: GuardApi.of().handleGuardDecision
};
