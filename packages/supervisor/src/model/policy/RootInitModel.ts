/** 任务根创建，CLI 与自动纳管共用。未指定领域守卫时回落 `minimal` 并记录 `policy_fallback`。
 *  调用方必须展示 `policy_fallback`：使用通用红线是合法状态，但不要将通用红线视为「已有领域判据」。 */

import {existsSync, mkdirSync} from "node:fs";
import {join} from "node:path";


import {PolicyModel, type Policy} from "./PolicyModel";
import {PathsModel} from "../record/PathsModel";
import {TaskStateModel} from "../record/TaskStateModel";
import type {TaskState} from "../../kernel/Types";


// 创建任务根的入参。
export interface CreateRootOptions {
  target: string;
  // 守卫名、文件路径，或省略以使用通用回落守卫。
  policySpec?: string | undefined;
  root: string;
  // 额外的守卫搜索目录（宿主 `skills/`）；由调用方解析，不在此处查找。
  policyDirs?: readonly string[];
  // 是否回退到通用守卫；省略时按“未指定守卫”推断。重建任务根时沿用原值。
  policyFallback?: boolean | undefined;
}


// 创建任务根的结果。`fallback` 为真表示使用的是通用回落守卫。
export interface CreateRootResult {
  root: string;
  policy: Policy;
  fallback: boolean;
}


// 任务根已存在。
export class RootExistsError extends Error {
  constructor(readonly root: string) {
    super(`already supervised: ${root}`);
  }
}


// 守卫不存在。`available` 列出可选的守卫名。
export class PolicyNotFoundError extends Error {
  constructor(
    readonly spec: string,
    readonly available: string[],
  ) {
    super(`policy not found: ${spec}`);
  }
}

export class RootInitModel {
  private static instance: RootInitModel | null = null;

  static of(): RootInitModel {
    return (RootInitModel.instance ??= new RootInitModel());
  }

  /**
   * 构造任务根的初始状态。
   *
   * CLI 与自动纳管共用这一份构造逻辑，避免两处分别构造时新增字段被另一处遗漏。
   */
  newState(target: string, policy: Policy, fallback: boolean): TaskState {
    const now = new Date().toISOString();
    return {
      version: 2,
      target,
      policy: policy.name,
      policy_path: policy.file,
      policy_fallback: fallback,
      next_action: "",
      blockers: [],
      created_at: now,
      updated_at: now,
    };
  }

  /**
   * 创建任务根：解析守卫、写 `state.json` 与 `inbox/` 目录。
   *
   * @throws 守卫无法解析时抛 `PolicyNotFoundError`；已存在 `state.json` 时抛 `RootExistsError`。
   */
  createTaskRoot(opts: CreateRootOptions): CreateRootResult {
    const fallback = opts.policyFallback ?? !opts.policySpec;
    const spec = opts.policySpec ?? "minimal";
    const policy = PolicyModel.of().loadPolicy(spec, opts.policyDirs ?? []);
    if (!policy) throw new PolicyNotFoundError(spec, PolicyModel.of().policyNames(opts.policyDirs ?? []));

    if (existsSync(TaskStateModel.of().pathOf(opts.root))) throw new RootExistsError(opts.root);

    const state = RootInitModel.of().newState(opts.target, policy, fallback);

    mkdirSync(join(PathsModel.of().supervisorDir(opts.root), "inbox"), {recursive: true});
    TaskStateModel.of().save(opts.root, state);

    return {root: opts.root, policy, fallback};
  }
}
