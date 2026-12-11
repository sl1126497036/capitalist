/**
 * 守卫参数取值入口：旧名 `--contract` 已移除，必须显式拒绝并给出替代参数——静默忽略会被视作“未指定守卫”并回退到
 *  minimal，原本生效的领域红线随之失效。
 */

import {CommandArgs, type Parsed} from "./CommandArgs";
import {Lang} from "../../kernel/Lang";
import {OutputUtils} from "../../kernel/util/OutputUtils";

export class PolicyArg {
  private static instance: PolicyArg | null = null;

  static of(): PolicyArg {
    return (PolicyArg.instance ??= new PolicyArg());
  }

  policyArgOf(p: Parsed): string | undefined {
    if (p.flags.contract !== undefined) {
      OutputUtils.die(
        Lang.of().t(
          "--contract has been renamed to --policy; rerun with --policy <name|path>",
          "`--contract` 已更名为 `--policy`，请改用 `--policy <名|路径>` 重新执行",
        ),
      );
    }
    return CommandArgs.of().flagString(p, "policy");
  }
}
