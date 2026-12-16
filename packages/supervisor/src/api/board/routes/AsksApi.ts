/** 待裁决问题接口：列出未裁决问题，接收用户答复。
 *  只对本机开放（路由表声明）：答复会重开派单并恢复执行，远端不能代替用户决定。 */

import {AskScopeRules} from "../../../domain/ask/AskScopeRules";
import {DirectiveRefRules} from "../../../model/rules/DirectiveRefRules";
import {PrerequisitesRules} from "../../../model/rules/PrerequisitesRules";
import type {RouteDef} from "../RouteDef";
import {API_CODE, ApiError} from "../../../kernel/Errors";
import type {InboxRecord} from "../../../model/dispatch/InboxModel";
import {InboxService} from "../../../service/loop/InboxService";
import {AskHoldService} from "../../../service/loop/AskHoldService";
import {DispatchReadsModel} from "../../../model/record/DispatchReadsModel";
import {DirectivesModel} from "../../../model/dispatch/DirectivesModel";
import {ThreadNoService} from "../../../service/usage/ThreadNoService";
import {AnswerService} from "../../../service/loop/AnswerService";
import {AskDismissService} from "../../../service/board/message/AskDismissService";
import {MessageRenderService} from "../../../service/board/message/MessageRenderService";
import {SUPERVISOR_THREAD} from "../../../service/board/chat/ChatDirectionService";
import type {BoardCtx} from "../../../service/board/BoardTypes";
import {BoardHttp} from "../BoardHttp";

export class AsksApi {
  private static instance: AsksApi | null = null;

  static of(): AsksApi {
    return (AsksApi.instance ??= new AsksApi());
  }

  /**
   * 对外视图：编号、问题、背景与选项，以及所属派单与会话键。
   * 文本经 {@link maskBoardText} 改写，与会话消息同一套规则；会话键用 `laneKeyOf` 计算，
   * 与 `/api/threads` 同源，前端按会话键将问题关联到对应会话。
   */
  private view(root: string, ask: InboxRecord, nos: Map<string, string>, lanes: Map<string, string>): Record<string, unknown> {
    const text = (v: unknown): string => MessageRenderService.of().maskBoardText(String(v ?? ""), nos);
    const dispatch = String(ask.dispatch ?? "");
    const shard = String(ask.shard ?? "");
    // 既无派单也无分片的问题由监工自己提出，归监工会话；若用 `laneKeyOf` 计算会得到
    // `main`，监工面板按自己的会话键过滤后看不到。
    const standalone = AskScopeRules.of().isStandalone({dispatch, shard});
    return {
      id: ask.id,
      kind: String(ask.kind ?? "question"),
      text: text(ask.text ?? ask.question),
      context: text(ask.context),
      options: Array.isArray(ask.options) ? ask.options.map((x) => text(x)) : [],
      allow_note: ask.allow_note === true,
      dispatch,
      no: dispatch ? nos.get(dispatch) ?? "" : "",
      worker: String(ask.worker ?? ""),
      shard,
      standalone,
      thread: standalone ? SUPERVISOR_THREAD : DirectiveRefRules.of().laneKeyOf({
        shard,
        lineage: lanes.get(dispatch) ?? ""
      }),
      by: String(ask.by ?? ""),
      at: String(ask.at ?? ""),
      // 挂起的任务号：界面按任务号显示答复将恢复哪些任务；未显示时仅提示存在待答问题。
      tasks: AskHoldService.of().heldTasksOf(root, ask),
    };
  }

  // 派单 id → 派生链首单：会话键按链计算，重派前后归属同一会话。
  private lanesOf(root: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const d of DispatchReadsModel.of().readDispatches(root)) {
      out.set(String(d.id), PrerequisitesRules.of().lineageOf(d));
    }
    return out;
  }

  handleAsks(ctx: BoardCtx): void {
    const root = ctx.opts.root;
    const nos = ThreadNoService.of().dispatchNoTable(root);
    const lanes = AsksApi.of().lanesOf(root);
    // 监工在处理的问题不显示在面板：工作进程一提问就打断用户，相当于跳过监工。
    BoardHttp.of().sendJson(ctx, {
      asks: InboxService.of().userAsks(root).map((a) => AsksApi.of().view(root, a, nos, lanes)),
    });
  }

  // 用户答复：写入答复记录并将答复送回派单；派单已结束时新建派单。
  handleAskDecision(ctx: BoardCtx): void {
    const body = (ctx.body ?? {}) as { id?: string; choice?: string; text?: string };
    const id = String(body.id ?? "").trim();
    if (!id) throw new ApiError(API_CODE.bad_request, "缺少 id 参数");
    const input: { by: "user"; choice?: string; text?: string } = {by: "user"};
    if (typeof body.choice === "string") input.choice = body.choice;
    if (typeof body.text === "string") input.text = body.text;
    const result = AnswerService.of().answerQuestion(ctx.opts.root, id, input);
    // 用户答复需要经过结论判定。接口先返回，判定在后台立即开始，避免看板空等下一轮轮询。
    if (result.ok && result.pending) {
      void AnswerService.of().applyPending(ctx.opts.root, () => {}).catch(() => {});
    }
    BoardHttp.of().sendJson(ctx, result);
  }

  // 处理看板的“不再提醒”请求：关闭问题并记录事件，供监工后续读取。
  handleAskDismiss(ctx: BoardCtx): void {
    const body = (ctx.body ?? {}) as { id?: string };
    const id = String(body.id ?? "").trim();
    if (!id) throw new ApiError(API_CODE.bad_request, "缺少 id 参数");
    BoardHttp.of().sendJson(ctx, AskDismissService.of().dismiss(ctx.opts.root, id));
  }

}


// 路由表项：路径与准入条件集中在文件末尾。
export const handleAsksRoute: RouteDef = {
  path: "/api/asks",
  exact: true,
  method: "GET",
  localOnly: "all",
  handler: AsksApi.of().handleAsks,
};

export const handleAskDecisionRoute: RouteDef = {
  path: "/api/asks/decision",
  exact: true,
  method: "POST",
  localOnly: "all",
  body: "prose",
  empty: "reject",
  handler: AsksApi.of().handleAskDecision,
};

export const handleAskDismissRoute: RouteDef = {
  path: "/api/asks/dismiss",
  exact: true,
  method: "POST",
  localOnly: "all",
  body: "prose",
  empty: "reject",
  handler: AsksApi.of().handleAskDismiss,
};
