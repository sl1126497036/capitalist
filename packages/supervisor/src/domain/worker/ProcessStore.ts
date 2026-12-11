// 进程原语：判活、获取进程树、发信号。全仓仅本文件直接对 pid 调用 `kill` 与 `ps`。
// 通用判活将 EPERM 按不存在处理；监工自检相反，见 `pidAlivePermissive`。阻塞睡眠由时钟模块负责，见 `kernel/util/SleepUtils`。

import {spawnSync} from "node:child_process";


export class ProcessStore {
  private static instance: ProcessStore | null = null;

  static of(): ProcessStore {
    return (ProcessStore.instance ??= new ProcessStore());
  }

  // 判断进程是否存在。信号 0 只探测存在性，不实际发送信号。
  // `pid <= 0` 必须在 kill 之前拦截：POSIX 下 `kill(0, 0)` 探测进程组、`kill(-1, 0)` 探测所有可见进程，
  // 均返回成功，会将“没有 pid”误判成“进程存在”。
  pidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  // 给单个进程发信号。进程已退出或不属于当前用户时返回 `false`：对调用方来说，
  // 信号未送达与已送达但进程已退出是同一结果。
  signal(pid: number, sig: NodeJS.Signals): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 给整个进程组发信号；负号是 POSIX 的组语义。
   *
   * 组已解散时返回 `false`，视为组内已无成员。
   */
  signalGroup(pgid: number, sig: NodeJS.Signals): boolean {
    if (!Number.isInteger(pgid) || pgid <= 0) return false;
    try {
      process.kill(-pgid, sig);
      return true;
    } catch {
      return false;
    }
  }

  // 判断进程是否存在；`EPERM`（进程存在但无权限发信号）也算存活。监工自检按这一判定：
  // 误判为不存在会触发重复回收，代价高于误留一个进程。其余判定见 `pidAlive`。
  pidAlivePermissive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  /**
   * 判断进程组内是否仍有进程；用于按组发信号后确认是否已清空。
   */
  groupAlive(pgid: number): boolean {
    if (!Number.isInteger(pgid) || pgid <= 0) return false;
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 获取进程自身与全部后代，父在前、子在后的顺序；必须在结束进程前调用，之后父子关系即消失。
   * 由一次 `ps` 快照构建父子表再遍历。Windows 返回空数组，该平台由 `taskkill /T` 遍历进程树。
   */
  descendants(pid: number): number[] {
    if (!Number.isInteger(pid) || pid <= 0) return [];
    if (process.platform === "win32") return [];
    const snap = spawnSync("ps", ["-Ao", "pid=,ppid="], {encoding: "utf8", timeout: 5000});
    if (snap.error || snap.status !== 0 || !snap.stdout) return [pid];

    const childrenOf = new Map<number, number[]>();
    for (const line of snap.stdout.split("\n")) {
      const matched = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (!matched) continue;
      const child = Number(matched[1]);
      const parent = Number(matched[2]);
      const siblings = childrenOf.get(parent);
      if (siblings) siblings.push(child);
      else childrenOf.set(parent, [child]);
    }

    const ordered: number[] = [];
    const queue = [pid];
    while (queue.length > 0 && ordered.length < 4096) {
      const current = queue.shift();
      if (current === undefined) break;
      ordered.push(current);
      const kids = childrenOf.get(current);
      if (kids) queue.push(...kids);
    }
    return ordered;
  }

  /**
   * 存活且未成僵尸的进程号集合；Windows 或无 `ps` 时返回 `null`。
   * 同步轮询阻塞事件循环，已退出的子进程停留在僵尸态，`pidAlive` 仍判定为存活，需排除。
   */
  livePids(): Set<number> | null {
    if (process.platform === "win32") return null;
    const snap = spawnSync("ps", ["-Ao", "pid=,stat="], {encoding: "utf8", timeout: 5000});
    if (snap.error || snap.status !== 0 || !snap.stdout) return null;
    const alive = new Set<number>();
    for (const line of snap.stdout.split("\n")) {
      const matched = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
      if (!matched) continue;
      if ((matched[2] ?? "").startsWith("Z")) continue;
      alive.add(Number(matched[1]));
    }
    return alive;
  }

  /**
   * 指定进程组内仍在运行（非僵尸）的进程号；Windows 或无法读取 `ps` 时返回 `null`。
   * 组内成员可能已经脱离父子链，但仍保留原组号，因此这是判断整组是否清空的最可靠依据。
   */
  groupLivePids(pgid: number): number[] | null {
    if (!Number.isInteger(pgid) || pgid <= 0) return [];
    if (process.platform === "win32") return null;
    const snap = spawnSync("ps", ["-Ao", "pid=,pgid=,stat="], {encoding: "utf8", timeout: 5000});
    if (snap.error || snap.status !== 0 || !snap.stdout) return null;
    const live: number[] = [];
    for (const line of snap.stdout.split("\n")) {
      const matched = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
      if (!matched) continue;
      if (Number(matched[2]) !== pgid) continue;
      if ((matched[3] ?? "").startsWith("Z")) continue;
      live.push(Number(matched[1]));
    }
    return live;
  }

  /**
   * 进程所在的进程组号；Windows 或无法读取时返回 0。
   * 组号等于自身 pid 才说明该进程为组长，按组发信号不会牵连父进程所在的组。
   */
  processGroupOf(pid: number): number {
    if (!Number.isInteger(pid) || pid <= 0) return 0;
    if (process.platform === "win32") return 0;
    const snap = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], {encoding: "utf8", timeout: 5000});
    return Number((snap.stdout ?? "").trim()) || 0;
  }
}
