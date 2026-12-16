/**
 * 结束进程的共用实现：供判定失败、监工退场、启动时回收孤儿进程三条路径共用。
 *
 * 先 SIGTERM，窗口内未退出再 SIGKILL，并确认进程已退出。
 */

import {spawn, spawnSync} from "node:child_process";


import {ProcessStore} from "../../domain/worker/ProcessStore";
import {SleepUtils} from "../../kernel/util/SleepUtils";

export class WorkerTerminateService {
  private static instance: WorkerTerminateService | null = null;

  static of(): WorkerTerminateService {
    return (WorkerTerminateService.instance ??= new WorkerTerminateService());
  }

  // 主会话内的阻塞等待；判定失败与回收使用同步路径，不使用 await。

  // 轮询等待进程退出；到期仍存活时返回 false。
  waitExit(pid: number, timeoutMs: number): boolean {
    const deadline = Date.now() + timeoutMs;
    for (; ;) {
      if (!ProcessStore.of().pidAlive(pid)) return true;
      if (Date.now() >= deadline) return false;
      SleepUtils.of().sleepSync(Math.min(200, Math.max(1, deadline - Date.now())));
    }
  }

  /**
   * 进程已退出时返回 `gone` 且不发信号；强杀后仍无法确认退出时返回 `unconfirmed`，由调用方决定后续。
   */
  killProcess(pid: number): "gone" | "term" | "kill" | "unconfirmed" {
    if (!Number.isInteger(pid) || pid <= 0) return "gone";
    if (!ProcessStore.of().pidAlive(pid)) return "gone";
    if (!ProcessStore.of().signal(pid, "SIGTERM")) {
      return WorkerTerminateService.of().waitExit(pid, 500) ? "gone" : "unconfirmed";
    }
    if (WorkerTerminateService.of().waitExit(pid, 3000)) return "term";
    // 强杀失败说明进程在两步之间退出，由后续确认处理。
    ProcessStore.of().signal(pid, "SIGKILL");
    return WorkerTerminateService.of().waitExit(pid, 2000) ? "kill" : "unconfirmed";
  }

  /**
   * 结束进程树：`.cmd` shim 使记录 pid 指向 cmd.exe，只结束记录的 pid 会留下宿主 CLI 及其拉起的工具进程。
   * 收集必须在发信号之前完成：进程退出后子进程由系统接管，父子关系消失，之后无法再找到后代进程。
   */
  killTree(pid: number): "gone" | "term" | "kill" | "unconfirmed" {
    if (!Number.isInteger(pid) || pid <= 0) return "gone";
    if (!ProcessStore.of().pidAlive(pid)) return "gone";
    if (process.platform === "win32") return WorkerTerminateService.of().killTreeWindows(pid);
    return WorkerTerminateService.of().killTreePosix(pid);
  }

  /**
   * 延迟强杀残留进程树。调用方已经先发过软终止信号，这里只负责收尾，不等待退出、不阻塞接口返回。
   * 定时器 unref，避免短生命周期 CLI 因收尾定时器而无法退出。
   */
  killTreeLater(pid: number, delayMs = 2500): void {
    if (!Number.isInteger(pid) || pid <= 0) return;
    const timer = setTimeout(() => WorkerTerminateService.of().forceKillTree(pid), delayMs);
    timer.unref?.();
  }

  // 延迟收尾时不再等待退出：进程仍存活才发强杀信号，平台分支与同步终止入口保持一致。
  private forceKillTree(pid: number): void {
    if (!ProcessStore.of().pidAlive(pid)) return;
    if (process.platform === "win32") {
      try {
        spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {windowsHide: true, stdio: "ignore"}).on("error", () => {
          // taskkill 不可用时不影响主流程，残留进程留待下次启动回收。
        });
      } catch {
        // 同上：进程已退出或系统无法创建 taskkill 时无需再向调用方抛错。
      }
      return;
    }

    if (ProcessStore.of().processGroupOf(pid) === pid) {
      ProcessStore.of().signalGroup(pid, "SIGKILL");
      return;
    }
    const members = ProcessStore.of().descendants(pid);
    for (const target of members.reverse()) ProcessStore.of().signal(target, "SIGKILL");
  }

  /**
   * Windows 无进程组信号，整个进程树只能使用 `taskkill /T`。
   *
   * 必须在根进程退出前执行：`/T` 沿父进程号递归，根进程一旦消失就找不到后代进程。
   */
  private killTreeWindows(pid: number): "kill" | "unconfirmed" {
    try {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {windowsHide: true, timeout: 8000});
    } catch {
      // 取不到 taskkill 时回退到单进程强杀，至少结束根进程。
      WorkerTerminateService.of().signal(pid, "SIGKILL");
    }
    return WorkerTerminateService.of().waitExit(pid, 3000) ? "kill" : "unconfirmed";
  }

  /**
   * POSIX：优先按进程组结束。工作进程由本插件以独立进程组启动，组号等于 pid 时一次信号覆盖全部后代进程，
   * 中间层先退出、后代进程由系统接管也不影响。不是组长（旧版本启动的进程）才回退到按快照逐个结束。
   */
  private killTreePosix(pid: number): "term" | "kill" | "unconfirmed" {
    if (ProcessStore.of().processGroupOf(pid) === pid) return WorkerTerminateService.of().killGroup(pid);

    const tree = ProcessStore.of().descendants(pid);
    for (const target of tree) WorkerTerminateService.of().signal(target, "SIGTERM");
    if (WorkerTerminateService.of().waitTreeExit(pid, tree, 3000)) return "term";

    // 收尾窗口内可能新建了子进程，重新取一次快照，与仍未退出的成员合并后强杀。
    const second = ProcessStore.of().descendants(pid);
    const survivors = new Set([...tree, ...second].filter((p) => ProcessStore.of().pidAlive(p)));
    for (const target of [...survivors].reverse()) WorkerTerminateService.of().signal(target, "SIGKILL");
    return WorkerTerminateService.of().waitTreeExit(pid, [...survivors], 2000) ? "kill" : "unconfirmed";
  }

  // 按组结束：软终止后保留收尾窗口，逾期未清空再强杀。
  private killGroup(pgid: number): "term" | "kill" | "unconfirmed" {
    WorkerTerminateService.of().signalGroup(pgid, "SIGTERM");
    if (WorkerTerminateService.of().waitGroupExit(pgid, 3000)) return "term";
    WorkerTerminateService.of().signalGroup(pgid, "SIGKILL");
    return WorkerTerminateService.of().waitGroupExit(pgid, 2000) ? "kill" : "unconfirmed";
  }

  private signal(pid: number, sig: NodeJS.Signals): void {
    ProcessStore.of().signal(pid, sig);
  }

  private signalGroup(pgid: number, sig: NodeJS.Signals): void {
    ProcessStore.of().signalGroup(pgid, sig);
  }

  // 组内是否还有未退出的进程。读取不到快照时回退到组探测，僵尸进程由 `ps` 快照排除。
  private waitGroupExit(pgid: number, timeoutMs: number): boolean {
    const deadline = Date.now() + timeoutMs;
    for (; ;) {
      const live = ProcessStore.of().groupLivePids(pgid);
      if (live === null) {
        if (!ProcessStore.of().groupAlive(pgid)) return true;
      } else if (live.length === 0) {
        return true;
      }
      if (Date.now() >= deadline) return false;
      SleepUtils.of().sleepSync(Math.min(200, Math.max(1, deadline - Date.now())));
    }
  }

  // 整个进程树是否均已退出。快照包含根进程，不必单独再判一次。
  private waitTreeExit(pid: number, tree: number[], timeoutMs: number): boolean {
    const deadline = Date.now() + timeoutMs;
    const members = tree.length > 0 ? tree : [pid];
    for (; ;) {
      const alive = ProcessStore.of().livePids();
      const remains = alive
        ? members.some((p) => alive.has(p))
        : members.some((p) => ProcessStore.of().pidAlive(p));
      if (!remains) return true;
      if (Date.now() >= deadline) return false;
      SleepUtils.of().sleepSync(Math.min(200, Math.max(1, deadline - Date.now())));
    }
  }
}
