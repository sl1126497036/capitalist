/** 术语转换的容错包装：转换函数缺失或抛错时原样返回，避免一处映射失败影响整个视图。 */

import {TermsService} from "../../context/TermsService";

export class ZhService {
  private static instance: ZhService | null = null;

  static of(): ZhService {
    return (ZhService.instance ??= new ZhService());
  }

  zhCall(fn: unknown, value: unknown, extra?: unknown): string {
    if (typeof fn !== "function") return String(value ?? "");
    try {
      return String((fn as (v: unknown, e?: unknown) => unknown)(value, extra) ?? "");
    } catch {
      return String(value ?? "");
    }
  }
}


export const zh = {
  status: (v: unknown): string => ZhService.of().zhCall(TermsService.of().zhStatus, v),
  cmd: (a: unknown, u?: unknown): string => ZhService.of().zhCall(TermsService.of().zhCommandLabel, a, u),
  kind: (k: unknown): string => ZhService.of().zhCall(TermsService.of().zhPolicyKind, k),
};
