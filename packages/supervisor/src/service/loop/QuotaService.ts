/**
 * 额度耗尽状态迁移。
 *
 * 何时标记、何时清除、标记时保留哪一段说明，均是编排判断；Model 侧仅负责读取与整份落盘。
 */

import {EMPTY as QUOTA_IDLE, QuotaModel} from "../../model/guard/QuotaModel";

export class QuotaService {
  private static instance: QuotaService | null = null;

  static of(): QuotaService {
    return (QuotaService.instance ??= new QuotaService());
  }

  // 记录“额度耗尽”。已标记过则只更新说明，不修改 at（时间表示耗尽开始的时间）。
  markQuotaExhausted(root: string, text: string): void {
    const cur = QuotaModel.of().readQuotaState(root);
    if (cur.exhausted) {
      QuotaModel.of().writeQuotaState(root, {...cur, text: text || cur.text});
      return;
    }
    QuotaModel.of().writeQuotaState(root, {exhausted: true, at: new Date().toISOString(), text: String(text ?? "")});
  }

  // 首次成功后清除。状态原本为空时不写盘（绝大多数调用均属此情形）。
  clearQuotaExhausted(root: string): void {
    if (!QuotaModel.of().readQuotaState(root).exhausted) return;
    QuotaModel.of().writeQuotaState(root, QUOTA_IDLE);
  }
}
