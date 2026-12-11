/**
 * 采集工作区的版本控制变动，供判定层核对；非版本控制仓库返回空数组。
 *
 * 仅报告变动本身，不判定变动归属；采集失败返回空数组，不使判定失败。
 */

import {execFile} from "node:child_process";
import {existsSync} from "node:fs";


// 本文件的阈值。调参仅在此处修改。
const LIMITS = Object.freeze({
  // 单条 git 命令的超时；采集不阻塞判定。
  gitTimeoutMs: 3000,
  // `status` 输出最多列出的行数，超出仅报告总数。
  statusMaxLines: 30,
  // 单个命令的输出上限（字节）。
  maxBuffer: 1024 * 1024,
});

export class WorkspaceFactsService {
  private static instance: WorkspaceFactsService | null = null;

  static of(): WorkspaceFactsService {
    return (WorkspaceFactsService.instance ??= new WorkspaceFactsService());
  }

  private run(cwd: string, args: string[]): Promise<string | null> {
    return new Promise((resolve) => {
      execFile(
        "git",
        ["-C", cwd, ...args],
        {timeout: LIMITS.gitTimeoutMs, maxBuffer: LIMITS.maxBuffer, windowsHide: true},
        (err, stdout) => {
          if (err) return resolve(null);
          resolve(String(stdout ?? ""));
        },
      );
    });
  }

  // 采集工作区的版本控制变动，返回可直接写入提示词的事实行；非版本控制仓库或 git 不可用时返回空数组。
  async workspaceFacts(root: string): Promise<string[]> {
    if (!existsSync(root)) return [];
    // 任务根可能是仓库子目录；`--show-toplevel` 同时确认仓库身份并取得仓库根，使路径为仓库相对路径。
    const top = (await WorkspaceFactsService.of().run(root, ["rev-parse", "--show-toplevel"]))?.trim();
    if (!top) return [];

    const status = await WorkspaceFactsService.of().run(top, ["status", "--porcelain=v1", "-uall"]);
    if (status === null) return [];
    const rows = status.split("\n").map((s) => s.replace(/\s+$/, "")).filter(Boolean);

    const out: string[] = [];
    if (rows.length) {
      const shown = rows.slice(0, LIMITS.statusMaxLines);
      out.push(`- 未提交变动 ${rows.length} 处：`);
      for (const r of shown) out.push(`    ${r.slice(0, 160)}`);
      if (rows.length > shown.length) out.push(`    （另有 ${rows.length - shown.length} 处未列出）`);
      // 未跟踪文件不进入 `diff --shortstat`，其数量由 `status` 反映。
      const stat = (await WorkspaceFactsService.of().run(top, ["diff", "--shortstat", "HEAD"]))?.trim();
      if (stat) out.push(`- 改动规模（相对最近一次提交）：${stat}`);
    } else {
      // 工作区干净不代表未做改动（可能已提交），附最近提交供核对，不区分提交者。
      const last = (await WorkspaceFactsService.of().run(top, ["log", "-1", "--format=%h %ad %s", "--date=short"]))?.trim();
      out.push(`- 工作区干净（无未提交变动）${last ? `；最近一次提交：${last.slice(0, 140)}（不区分提交者）` : ""}`);
    }
    return out;
  }
}
