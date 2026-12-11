/** 守卫热加载与回滚：重读守卫判断变化，失败保留上一份可用守卫，回滚用上一版本覆盖。
 *  “读文件 → 比较 mtime 与哈希 → 沿用 / 采用 / 抛出异常”是调度层的决定；Model 只给 `readPolicyFile`、`savePrevPolicy` / `readPrevPolicy`、
 *  `hashContent` / `metaOf` 这些单点能力。 */

import {TextUtils} from "../../kernel/util/TextUtils";
import type {PolicyData} from "../../kernel/Types";
import {type HotPolicy, type Policy, PolicyModel} from "../../model/policy/PolicyModel";
import {PolicyGateRules} from "../../model/rules/PolicyGateRules";
import {LedgerModel} from "../../model/record/LedgerModel";

export class PolicyReloadService {
  private static instance: PolicyReloadService | null = null;

  static of(): PolicyReloadService {
    return (PolicyReloadService.instance ??= new PolicyReloadService());
  }

  /**
   * 每轮调度调用：重读守卫，按 mtime 与内容哈希判断变化。解析失败且 `prev` 存在时，沿用上一份守卫并上报 `error`、不中断调度；
   * 首次读取即失败（无 `prev`）则抛出异常，由调用方决定退出还是改用默认。
   * @param prev 上一份守卫的定位信息与哈希，用于比对。@param fallbackFile 按名定位失败时改读的文件（`capitalist adopt` 记下的绝对路径）。
   * @throws 首读即解析失败时抛出。
   */
  reloadPolicy(
    spec: string,
    searchDirs: readonly string[] = [],
    prev?: { file: string; mtimeMs: number; hash: string; policy: Policy },
    fallbackFile?: string,
  ): HotPolicy {
    let res = PolicyModel.of().readPolicyFile(spec, searchDirs);
    /* 守卫文件不一定在宿主 skills 目录下（比如 adopt 时提供的是任务根外的路径），
       按名无法找到则回退到 adopt 记录的绝对路径，避免每轮调度重复上报解析失败。 */
    if (!res.ok && fallbackFile) {
      const byPath = PolicyModel.of().readPolicyFile(fallbackFile, []);
      if (byPath.ok) res = byPath;
    }
    if (!res.ok) {
      if (prev) {
        return {
          policy: prev.policy,
          file: prev.file,
          mtimeMs: prev.mtimeMs,
          hash: prev.hash,
          changed: false,
          error: res.error,
          prev: undefined,
          next: undefined,
        };
      }
      throw new Error(res.error);
    }
    const hash = PolicyGateRules.of().hashContent(res.raw);
    const changed =
      !prev || prev.file !== res.file || prev.mtimeMs !== res.mtimeMs || prev.hash !== hash;
    return {
      policy: res.policy,
      file: res.file,
      mtimeMs: res.mtimeMs,
      hash,
      changed,
      prev: prev ? PolicyModel.of().metaOf(prev.policy) : undefined,
      next: PolicyModel.of().metaOf(res.policy),
    };
  }

  rollbackPolicy(root: string, file: string): PolicyData | null {
    const prev = PolicyModel.of().readPrevPolicy(root);
    if (!prev) return null;
    try {
      PolicyModel.of().writePolicyFile(file, prev);
      return prev;
    } catch (err) {
      LedgerModel.of().recordEvent(root, "policy_rollback_failed", {
        file,
        error: TextUtils.errText(err),
      });
      return null;
    }
  }
}
