/**
 * 工作区准备自检：宿主首次进入某目录时会写一份项目配置，这一步在受限目录下会失败。
 * 失败信息需转换为可操作的修复建议，`status` 与 `supervise` 共用同一份判定。
 */

import {join} from "node:path";
import {TextUtils} from "../../kernel/util/TextUtils";
import {Lang} from "../../kernel/Lang";
import {AgentRegistry} from "../../adapter/agent/AgentRegistry";
import {OutputUtils} from "../../kernel/util/OutputUtils";


export interface WorkspaceCheckResult {
  ok: boolean;
  impl: string | null;
  message: string;
  fix: string | null;
}

export class WorkspaceCheck {
  private static instance: WorkspaceCheck | null = null;

  static of(): WorkspaceCheck {
    return (WorkspaceCheck.instance ??= new WorkspaceCheck());
  }

  /**
   * 工作区准备自检。
   *
   * 宿主首次进入某目录会写一份项目配置（如 settings.json）。在受限目录（EPERM / 只读 /
   * 被占用）下会失败，失败信息转换为明确的警告，并给出按平台可执行的修复方式。
   *
   * 复用宿主声明的 workspace facet 执行准备动作。成功时配置就位，失败时返回原始错误信息。
   * 操作幂等，配置已存在时不重写。
   */
  checkWorkspacePrepare(root: string): WorkspaceCheckResult {
    const impls = AgentRegistry.of().all().filter((i) => i.workspace);
    if (impls.length === 0) return {ok: true, impl: null, message: "", fix: null};
    for (const impl of impls) {
      let r: { ok: boolean; added: boolean; message: string };
      try {
        r = impl.workspace!.prepare(root);
      } catch (err) {
        return {
          ok: false,
          impl: impl.id,
          message: Lang.of().t(`Workspace preparation threw: ${TextUtils.errText(err)}`, `工作区准备失败：${TextUtils.errText(err)}`),
          fix: WorkspaceCheck.of().workspaceFixHint(root, String((err as Error)?.message ?? "")),
        };
      }
      if (!r.ok) {
        return {
          ok: false,
          impl: impl.id,
          message: r.message,
          fix: WorkspaceCheck.of().workspaceFixHint(root, r.message)
        };
      }
    }
    return {ok: true, impl: null, message: "", fix: null};
  }

  // 将工作区准备失败的原始信息转换为可操作的修复建议。
  workspaceFixHint(root: string, msg: string): string {
    const isPerm = /EPERM|EACCES|permission|权限|拒绝|access/i.test(msg);
    if (isPerm) {
      return Lang.of().t(
        [
          "The workspace config directory could not be written (permissions / read-only / locked). Fixes:",
          `  1. Check the current user can write to the task root (Windows: folder Properties -> Security, or icacls "${root}")`,
          "  2. Close processes that may hold the config files (settings.json / project config): editors, other agent sessions, IDEs",
          "  3. If the task root is on a read-only mount or a controlled directory, pick a writable directory and run capitalist start again",
          "  4. Re-check with capitalist status, or start capitalist supervise again",
        ].join("\n"),
        [
          "工作区配置目录写入被拒绝（权限 / 只读 / 被占用）。可按以下方式修复：",
          `  1. 确认当前用户对任务根有写权限（Windows：右键目录->属性->安全；或 icacls "${root}"）。`,
          "  2. 关闭可能占用配置文件（settings.json / 项目配置）的进程：编辑器、其他 agent 会话、IDE。",
          "  3. 若任务根在只读挂载或受控目录，换一个可写目录后重新执行 capitalist start。",
          "  4. 修复后执行 capitalist status 复检，或重新执行 capitalist supervise。",
        ].join("\n"),
      );
    }
    return Lang.of().t("Fix per the failure above and retry: capitalist status | capitalist supervise", "按上述失败信息修复后重试：capitalist status | capitalist supervise");
  }
}
