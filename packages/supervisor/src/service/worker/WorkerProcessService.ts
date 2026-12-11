/** 监工与工作进程的启动 / 终止原语：只回答“信号是否发出”“新进程是否拉起”，不判记录、不写答复。
 *  需要“先软后强并确认退出”的场景用 `ReapService` 的 `killWorkerPid`，等待进程实际消失。 */

import {spawn} from "node:child_process";
import {SupervisorRecordModel} from "../../model/record/SupervisorRecordModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";


// 拉起新监工所需的参数：全部来自监工记录与宿主声明，本模块不自己推导。
interface SpawnSpec {
  // 新进程的工作目录，即任务根。
  cwd: string;
  // CLI 入口路径（`process.argv[1]`）。
  cli: string;
  // 任务名，`supervise` 的位置参数。
  target: string;
  policy: string;
  // 并行度；非正数表示不传，按监工默认。
  workers: number;
  // 宿主声明（`--agent`），由适配层给出；空串表示按默认宿主。
  declaredHost: string;
  // 被替换的旧进程 pid，拉起器等待其退出后再启动新进程。
  oldPid: number;
}


/**
 * 拉起器的脚本正文：等旧进程真的退出后再起新进程。
 *
 * 用内联脚本而不是另建文件：脚本只做“等旧 pid 消失 → spawn → 退出”这一件事，
 * 以目标根为 cwd、不继承宿主端口。等待逻辑必须留在子进程里——宿主里阻塞等待
 * 会一并阻塞 HTTP 响应。
 */
const RESTART_LAUNCHER = `
const { spawn } = require("node:child_process");
const args = JSON.parse(process.env.CAPITALIST_RELAUNCH_ARGS || "[]");
const oldPid = Number(process.env.CAPITALIST_RELAUNCH_PID || 0);
const cwd = process.env.CAPITALIST_RELAUNCH_CWD || process.cwd();
const deadline = Date.now() + 25000;
function gone() {
  if (!oldPid) return true;
  try { process.kill(oldPid, 0); return false; } catch { return true; }
}
function tick() {
  if (gone() || Date.now() > deadline) {
    try {
      const c = spawn(process.execPath, args, { cwd: cwd, detached: true, stdio: "ignore", windowsHide: true });
      c.unref();
    } catch (e) {}
    return;
  }
  setTimeout(tick, 200);
}
setTimeout(tick, 400);
`;

export class WorkerProcessService {
  private static instance: WorkerProcessService | null = null;

  static of(): WorkerProcessService {
    return (WorkerProcessService.instance ??= new WorkerProcessService());
  }

  /**
   * 向进程发 SIGTERM。
   *
   * @returns 信号是否发出。进程已退出或 pid 不可用时为 `false`——这两种情况下“未发出去”与
   *   “发出去但进程已经不在”结果一致，调用方据此只影响答复措辞，不影响记录。
   */
  terminatePid(pid: number): boolean {
    return ProcessStore.of().signal(pid, "SIGTERM");
  }

  /**
   * 关停一个监工：先写停止哨兵，再给进程发信号。
   *
   * 顺序不能颠倒：信号先到时进程可能在下一轮调度前被终止，停止哨兵无法写入，
   * 重新拉起时会按“意外退出”处理。结束失败（pid 已消失）时哨兵仍在，监工下轮自行退出。
   *
   * @returns 实际结束的 pid；无可结束的进程时为 0。
   */
  stopSupervisor(root: string, reason: string): number {
    const rec = SupervisorRecordModel.of().loadSupervisor(root);
    SupervisorRecordModel.of().requestSupervisorStop(root, reason);
    const pid = Number(rec?.pid ?? 0);
    return pid > 0 && WorkerProcessService.of().terminatePid(pid) ? pid : 0;
  }

  /**
   * 另启动一个独立拉起器，待旧 pid 退出后启动新监工。
   *
   * 必须独立进程：新监工不能继承宿主端口（`SERVER__PORT`），而宿主进程需要先
   * 返回响应。拉起器与宿主完全解耦，宿主退出不影响拉起器。
   *
   * @returns 拉起器 pid。
   * @throws spawn 失败时原样抛出，由调用方决定答复。
   */
  spawnSupervisor(spec: SpawnSpec): number {
    const args = [spec.cli, "supervise", spec.target, "--root", spec.cwd];
    if (spec.policy) args.push("--policy", spec.policy);
    if (Number.isFinite(spec.workers) && spec.workers > 0) args.push("--workers", String(spec.workers));
    /*
     * 工作进程宿主不在重启参数里：新进程按自身宿主环境重新判定，与首次启动同一规则。
     * 透传旧的 worker_host 会使判定结果沿用历史值。
     */
    if (spec.declaredHost) args.push("--agent", spec.declaredHost);

    const env = {...process.env};
    delete env.SERVER__PORT;
    env.CAPITALIST_RELAUNCH_PID = String(spec.oldPid);
    env.CAPITALIST_RELAUNCH_ARGS = JSON.stringify(args);
    env.CAPITALIST_RELAUNCH_CWD = spec.cwd;

    const launcher = spawn(process.execPath, ["-e", RESTART_LAUNCHER], {
      cwd: spec.cwd,
      detached: true,
      stdio: "ignore",
      env,
    });
    launcher.unref();
    return launcher.pid ?? 0;
  }
}
