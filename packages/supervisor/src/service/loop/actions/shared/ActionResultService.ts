// 统一的拒绝结果：`ok: false`、`detail` 留空，答复文案由调用方提供。

import type {SupervisorResult} from "../../../channel/DirectService";

export class ActionResultService {
  private static instance: ActionResultService | null = null;

  static of(): ActionResultService {
    return (ActionResultService.instance ??= new ActionResultService());
  }

  reject(reason: string): SupervisorResult {
    return {ok: false, reason, detail: ""};
  }
}
