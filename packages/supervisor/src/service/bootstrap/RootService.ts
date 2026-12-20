/** 启动前的任务根检查与创建：监工负责建根，工作进程不参与。无根时先征得用户确认并写入完整路径——
 *  在错误目录建根后监工与工作进程均位于错误目录中，事后只能靠 restart 重新开始。
 *  仅询问建根一项：任务目标不阻止启动，不填则留空。 */

import {createInterface} from "node:readline";
import {TextUtils} from "../../kernel/util/TextUtils";


import {RootInitModel} from "../../model/policy/RootInitModel";
import {TaskStateModel} from "../../model/record/TaskStateModel";
import {HostPaths} from "../../adapter/agent/HostPaths";
import {Lang} from "../../kernel/Lang";


// 建根入参；取自监工启动参数，仅保留这些项。
export interface BootstrapOptions {
  root: string;
  target?: string | undefined;
  policySpec?: string | undefined;
}


export type BootstrapResult = { ok: true; created: boolean } | { ok: false; message: string };

export class RootService {
  private static instance: RootService | null = null;

  static of(): RootService {
    return (RootService.instance ??= new RootService());
  }

  // 已有任务根直接继续；无时按交互与否决定询问或返回可执行命令。
  async ensureRoot(opts: BootstrapOptions): Promise<BootstrapResult> {
    if (RootService.of().rootExists(opts.root)) return {ok: true, created: false};

    const root = opts.root;
    let target = String(opts.target ?? "").trim();
    if (!target) {
      if (!(process.stdin.isTTY === true && process.stdout.isTTY === true)) {
        return {
          ok: false,
          message: Lang.of().t(
            `No task root at ${root}. Run capitalist supervise "<goal>" in a terminal to create and start one; non-interactive sessions do not create roots.`,
            `当前 ${root} 路径下无任务根。在终端执行 capitalist supervise "<目标>" 可创建并启动；非交互环境不代为创建。`,
          ),
        };
      }
      const asked = await RootService.of().askNewRoot(root);
      if (asked === null) {
        return {
          ok: false,
          message: Lang.of().t("Task root not created; supervisor not started.", "未创建任务根，监工未启动。")
        };
      }
      target = asked;
    }
    try {
      RootInitModel.of().createTaskRoot({
        target,
        policySpec: opts.policySpec,
        root,
        policyDirs: HostPaths.of().skillDirs(),
      });
      return {ok: true, created: true};
    } catch (err) {
      return {
        ok: false,
        message: Lang.of().t(
          `[supervisor] failed to create task root: ${TextUtils.errText(err)}`,
          `[监工] 建根失败：${TextUtils.errText(err)}`,
        ),
      };
    }
  }

  /**
   * 询问是否建根，不区分目标。
   *
   * 任务目标仅为描述，不参与建根与推进判据，因此不阻止启动；需要时由后续动作补充，
   * 或在启动命令里直接附带目标跳过该项询问。
   *
   * @returns 确认建根返回空串（目标留空）；拒绝返回 null。
   */
  private askNewRoot(root: string): Promise<string | null> {
    return new Promise((resolve) => {
      const rl = createInterface({input: process.stdin, output: process.stdout});
      void (async () => {
        const yes = await new Promise<string>((done) =>
          rl.question(
            Lang.of().t(`No task root at ${root}. Create one? [y/n] `, `当前 ${root} 路径下无任务根，是否创建？[y/n] `),
            (a) => done(String(a ?? "").trim()),
          ),
        );
        rl.close();
        resolve(/^(y|yes|是)$/i.test(yes) ? "" : null);
      })();
    });
  }

  /** 任务根是否已建档；口径与 ensureRoot 内部一致，供写盘前的建根确认闸使用。 */
  rootExists(root: string): boolean {
    try {
      return TaskStateModel.of().load(root) !== null;
    } catch {
      return false;
    }
  }
}
