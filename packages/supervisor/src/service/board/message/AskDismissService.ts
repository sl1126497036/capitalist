/** 用户关闭问题（“不再提醒”），并清除收尾补派对应的待确认轮次。
 *  关闭事件写入台账，监工下一轮对话上下文会读取该事件，见 ReloadCompareService.dismissedAskLines。 */

import {AskLifecycleService} from "../../loop/AskLifecycleService";
import {WrapUpService} from "../../loop/WrapUpService";

// 关闭结果：是否成功、失败原因，以及问题所属的派单（全局问题为空）。
export interface AskDismissResult {
  ok: boolean;
  why: string;
  dispatch: string;
}


export class AskDismissService {
  private static instance: AskDismissService | null = null;

  static of(): AskDismissService {
    return (AskDismissService.instance ??= new AskDismissService());
  }

  /** 关闭一条待答问题，不提交答复；监工收到关闭事件后决定下一步。 */
  dismiss(root: string, id: string): AskDismissResult {
    const res = AskLifecycleService.of().dismiss(root, id);
    if (!res.ok) return res;
    // 收尾补派确认关闭后，同一批缺口不再重复发起提问。
    WrapUpService.of().dropPendingAsk(root, id);
    return res;
  }
}