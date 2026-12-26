/** 用户操作的权限裁决：将“批准 / 拒绝”记入权限记录、通知工作进程、解除等待挂起。
 *  转用户裁决的权限申请只属于权限通道，不登记提问；等待与唤醒由 `GuardHoldService` 自行承担。
 *  监工自动裁决在 `GuardJudgeService`，两者写同一份申请记录，状态冲突判定共用一套表述。 */

import {GuardLedgerModel} from "../../model/guard/GuardLedgerModel";
import {GUARD_STATUS, GUARD_VERDICT, GuardRequestsModel} from "../../model/guard/GuardRequestsModel";
import {API_CODE, ApiError, DomainError, FUNCTION_CODE} from "../../kernel/Errors";
import {GuardJudgeService} from "./GuardJudgeService";
import {GuardHoldService} from "./GuardHoldService";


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
   * 批准仅对本次动作有效：指令里写明“按原命令重新执行一次”，而非长期放行。
   * 裁决后由权限通道解除本申请造成的挂起并唤醒派单；同一申请只能裁决一次，避免重复投递指令。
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
    if (rec.status !== GUARD_STATUS.escalated) {
      throw new DomainError(FUNCTION_CODE.conflict, `申请 ${id} 不在等待用户裁决状态`, {extra: {status: rec.status}});
    }

    const why = String(input.why ?? "").trim();
    const alternative = String(input.alternative ?? "").trim();
    GuardLedgerModel.of().appendDecision(root, id, verdict, "user", why || "用户裁决", alternative);

    GuardJudgeService.of().notifyWorker(
      root,
      {worker: rec.worker, dispatch: rec.dispatch, paths: rec.paths},
      verdict === GUARD_VERDICT.allow
        ? `【用户已批准】\n${rec.paths.join("、")}\n按原命令重新执行一次。`
        : [
          "【用户已拒绝】",
          rec.paths.join("、"),
          why ? `理由：${why}` : "",
          alternative ? `替代方案：${alternative}` : "无替代方案时，暂停操作并等待用户进一步说明。",
        ]
          .filter(Boolean)
          .join("\n"),
    );
    GuardHoldService.of().release(root, id, verdict === GUARD_VERDICT.allow ? "用户批准" : "用户拒绝");

    return {id, verdict};
  }
}
