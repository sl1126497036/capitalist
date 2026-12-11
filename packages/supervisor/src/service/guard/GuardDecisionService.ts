/** 用户操作的权限裁决：将“批准 / 拒绝”记入记录、关闭问题、通知工作进程。监工自动裁决在 `GuardJudgeService`，
 *  两者写同一份申请记录，故状态冲突判定与通知规则共用一套表述，避免同一卡片显示两种结论。 */

import {GuardLedgerModel} from "../../model/guard/GuardLedgerModel";
import {InboxModel} from "../../model/dispatch/InboxModel";
import {GUARD_STATUS, GUARD_VERDICT, GuardRequestsModel} from "../../model/guard/GuardRequestsModel";
import {API_CODE, ApiError, DomainError, FUNCTION_CODE} from "../../kernel/Errors";
import {GuardJudgeService} from "./GuardJudgeService";


export interface UserDecisionResult {
  id: string;
  verdict: string;
}

export class GuardDecisionService {
  private static instance: GuardDecisionService | null = null;

  static of(): GuardDecisionService {
    return (GuardDecisionService.instance ??= new GuardDecisionService());
  }

  /**
   * 用户裁决一次申请。
   *
   * 批准仅对本次动作有效：答复里写明“按原命令重新执行一次”，而非长期放行。
   * 转给用户裁决时登记过问题（`rec.ask`），裁决完成后必须一并关闭，否则监工将持续按“待裁决”暂停派单。
   */
  decideAsUser(
    root: string,
    input: { id?: string; verdict?: string; why?: string; alternative?: string },
  ): UserDecisionResult {
    const id = String(input.id ?? "").trim();
    const verdict = String(input.verdict ?? "").trim();
    if (!id || (verdict !== GUARD_VERDICT.allow && verdict !== GUARD_VERDICT.deny)) {
      throw new ApiError(API_CODE.bad_request, "缺少申请编号，或结论不是 allow / deny");
    }

    const rec = GuardRequestsModel.of().readGuardRequests(root).find((r) => r.id === id);
    if (!rec) throw new DomainError(FUNCTION_CODE.target_missing, `未找到编号为 ${id} 的申请`);
    if (rec.status === GUARD_STATUS.allowed || rec.status === GUARD_STATUS.denied) {
      throw new DomainError(FUNCTION_CODE.conflict, `申请 ${id} 已有结论`, {extra: {status: rec.status}});
    }

    const why = String(input.why ?? "").trim();
    const alternative = String(input.alternative ?? "").trim();
    GuardLedgerModel.of().appendDecision(root, id, verdict, "user", why || "用户裁决", alternative, rec.ask);

    if (rec.ask) InboxModel.of().answerAsk(root, rec.ask, verdict === GUARD_VERDICT.allow ? "允许这次操作" : "不允许这次操作");

    GuardJudgeService.of().notifyWorker(
      root,
      {worker: rec.worker, dispatch: rec.dispatch, paths: rec.paths},
      verdict === GUARD_VERDICT.allow
        ? `【用户已批准】${rec.paths.join("、")}\n按原命令重新执行一次。`
        : [
          `【用户已拒绝】${rec.paths.join("、")}`,
          alternative ? `替代方案：${alternative}` : "无替代方案时，暂停操作并等待用户进一步说明。",
        ].join("\n"),
    );

    return {id, verdict};
  }
}
