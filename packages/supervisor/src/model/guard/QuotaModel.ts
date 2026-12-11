// 模型额度耗尽的状态：读与整份写入；何时标记、何时清除在 service/loop/quota.ts。
import {readFileSync, writeFileSync} from "node:fs";


import {model as modelLoc} from "../record/PathLayoutModel";


export interface QuotaState {
  // 是否处于“额度耗尽”判定中
  exhausted: boolean;
  // 判定时间（ISO）；未知为空串
  at: string;
  text: string;
}


export const EMPTY: QuotaState = {exhausted: false, at: "", text: ""};

export class QuotaModel {
  private static instance: QuotaModel | null = null;

  static of(): QuotaModel {
    return (QuotaModel.instance ??= new QuotaModel());
  }

  private statePath(root: string): string {
    return modelLoc.quota(root);
  }

  /**
   * 读当前额度状态；文件不存在或内容损坏时返回“未耗尽”。
   *
   * 不按时间过期。只有一次成功的模型调用才能证明额度恢复；记录时间不能作为依据，期间无成功调用就无恢复的证据。
   */
  readQuotaState(root: string): QuotaState {
    let raw: string;
    try {
      raw = readFileSync(QuotaModel.of().statePath(root), "utf8");
    } catch {
      return EMPTY;
    }
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return EMPTY;
    }
    if (j.exhausted !== true) return EMPTY;
    return {exhausted: true, at: String(j.at ?? ""), text: String(j.text ?? "")};
  }

  // 整份写入额度状态。判定与合并顺序在 Service，这里只落盘（写入失败不影响主流程）。
  writeQuotaState(root: string, state: QuotaState): void {
    try {
      writeFileSync(QuotaModel.of().statePath(root), JSON.stringify(state), "utf8");
    } catch {
      // 写入失败不影响主流程：状态位仅供界面使用
    }
  }
}
