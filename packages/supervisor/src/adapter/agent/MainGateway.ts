#!/usr/bin/env node
/**
 * Hook 入口，由宿主进程调用：`capitalist-hook <event> [--agent <id>]` 处理一个事件，`--selftest` 只打印事件映射。
 * 事件名可写原生名（`PreToolUse`）或中性名（`action`），安装器写原生名。退出码 0 放行（内部错误也退 0），2 给忽略结构化输出的宿主。
 * 例外是“监工已不在了”：由 `orphanGuard` 判定，先向工作进程日志写入一行说明再退出 1——这不属于 hook 出错，而应由工作进程自行结束。
 */

import {HostDetectGateway} from "./HostDetectGateway";
import {existsSync, readFileSync, statSync, writeFileSync} from "node:fs";


import {AgentRegistry} from "./AgentRegistry";
import {HookDispatchGateway} from "./HookDispatchGateway";

// 组装根：业务取值在这里装配，适配层只声明端口形状。
import {HOOK_PORTS} from "../../WireHook";
import {workers as workersLoc} from "../../model/record/PathLayoutModel";
import {OrphanGuardGateway} from "./OrphanGuardGateway";
import type {HostImpl, NativePayload} from "./ContractGateway";


// 本文件的阈值。调参只改这里。
const LIMITS = Object.freeze({
  // 两次心跳落盘之间的最小间隔，单位毫秒。
  heartbeatMinGapMs: 2000,
  /**
   * 等 stdin 的首次数据上限，单位毫秒。
   *
   * 宿主调 hook 时会将事件写成 JSON 从 stdin 传入。读取必须带超时：`-p` 模式下
   * 宿主的管道不保证在 hook 退出前关闭，同步读到 EOF 会一直等到宿主超时，
   * 宿主又在等 hook 返回，于是双方互相等待，整条命令表现为阻塞。
   */
  stdinWaitMs: 800,
});


interface Args {
  event: string;
  hostArg: string | null;
  selftest: boolean;
}

export class MainGateway {
  private static instance: MainGateway | null = null;

  static of(): MainGateway {
    return (MainGateway.instance ??= new MainGateway());
  }

  /**
   * 续写当前工作进程的心跳。
   *
   * 写入 `.capitalist/workers/<id>.json` 的 `heartbeat_at` 与 `heartbeat_ts`。缺少 `CAPITALIST_WORKER_ID`
   * 或 `CAPITALIST_ROOT`、文件不存在、距上次写入不足最小间隔、读写失败时均不写。
   *
   * 监工判活只读 `heartbeat_ts`，启动时写入一次。不续写时，超过超时阈值的正常工作
   * 会被判定失败并重派，重派是新上下文。
   */
  private touchWorkerHeartbeat(): void {
    const id = process.env.CAPITALIST_WORKER_ID;
    const root = process.env.CAPITALIST_ROOT;
    if (!id || !root) return;
    const file = workersLoc.record(root, id);
    try {
      if (!existsSync(file)) return;
      if (Date.now() - statSync(file).mtimeMs < LIMITS.heartbeatMinGapMs) return;
      const rec = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      rec.heartbeat_at = new Date().toISOString();
      rec.heartbeat_ts = Date.now() / 1000;
      writeFileSync(file, JSON.stringify(rec, null, 2));
    } catch {
      // 心跳写失败不影响判定
    }
  }

  // 解析命令行：事件名、`--agent` 取值、是否自检。无法识别的参数按事件名归入 `event`。
  private parseArgs(argv: string[]): Args {
    const rest: string[] = [];
    let hostArg: string | null = null;
    let selftest = false;

    for (let i = 0; i < argv.length; i += 1) {
      const a = argv[i] as string;
      // 宿主 id，由安装器写入。
      if (a === "--agent" || a === "-A") {
        hostArg = argv[i + 1] ?? null;
        i += 1;
      } else if (a.startsWith("--agent=")) {
        hostArg = a.slice("--agent=".length);
      } else if (a === "--selftest") {
        selftest = true;
      } else {
        rest.push(a);
      }
    }
    return {event: rest[0] ?? "", hostArg, selftest};
  }

  /**
   * 读 stdin。
   *
   * TTY（手工执行）时直接给空对象。非 TTY 时最多等 {@link LIMITS.stdinWaitMs}：
   * 收齐后立即返回，超时则用已收到的部分，未收到则返回空对象。
   * 未取得完整事件时按空事件处理，直接放行，不阻断宿主。
   */
  private readStdin(): Promise<string> {
    if (process.stdin.isTTY) return Promise.resolve("{}");
    return new Promise((resolve) => {
      let buf = "";
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          process.stdin.destroy();
        } catch {
          // 已关闭时忽略
        }
        resolve(buf.trim() || "{}");
      };
      const timer = setTimeout(finish, LIMITS.stdinWaitMs);
      try {
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk: string) => {
          buf += chunk;
        });
        process.stdin.on("end", finish);
        process.stdin.on("error", finish);
        process.stdin.resume();
      } catch {
        finish();
      }
    });
  }

  /**
   * 取得要用的 impl。
   *
   * 显式 `--agent` 只加载那一个，取值经 `normalize` 归一；未指定时才按目录推断。未知 id 返回
   * null，不使用探测结果。
   */
  private pickImpl(hostArg: string | null): HostImpl | null {
    if (hostArg) {
      const id = AgentRegistry.of().normalize(hostArg);
      return id ? AgentRegistry.of().byId(id) : null;
    }
    return AgentRegistry.of().byId(HostDetectGateway.of().detect());
  }

  // 打印 impl 的身份、配置文件位置与事件映射，不处理事件。
  private selftest(impl: HostImpl): number {
    const points = ["PreToolUse", "UserPromptSubmit", "Stop", "PreCompact", "on_action", "unknown"];
    const lines = [
      `host: ${impl.id} (${impl.label})`,
      `config: ~/${impl.configDir}/${impl.settingsFile}`,
      "event map:",
      ...points.map((p) => `  ${p} -> ${impl.hook.pointFor(p) ?? "（不处理）"}`),
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  }

  async main(): Promise<number> {
    const args = MainGateway.of().parseArgs(process.argv.slice(2));

    // 先自查监工是否存活，再读 stdin。
    if (!args.selftest) OrphanGuardGateway.of().guardSupervisor();

    const impl = MainGateway.of().pickImpl(args.hostArg);

    if (!impl) {
      // 未知宿主不阻断宿主进程（放行），但要在 stderr 说明。
      process.stderr.write(`未知宿主：${args.hostArg ?? "（无可用默认实现）"}。用 capitalist hosts 查看可用 id。\n`);
      return 0;
    }

    if (args.selftest) return MainGateway.of().selftest(impl);

    if (!args.event) {
      process.stderr.write("用法：capitalist-hook <事件名> [--agent <宿主>] [--selftest]\n");
      return 0; // 参数错误不阻断宿主
    }

    let payload: NativePayload = {};
    try {
      const raw = (await MainGateway.of().readStdin()).trim();
      const parsed = raw ? JSON.parse(raw) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as NativePayload;
      }
    } catch {
      payload = {}; // payload 解析失败也按空事件处理，直接放行：hook 自身故障不应阻断宿主
    }

    const mapped = impl.hook.pointFor(args.event);
    if (mapped === null) return 0; // 无法映射的事件不参与监督

    /*
     * 状态注入只在工作进程内有意义：注入把监工状态与待处理插话送入模型上下文。
     * 监工探测与用户手工打开的一次性会话沿用同一条启动路径，注入对这两类会话既无意义又有代价——
     * 组装简报要读任务状态与插话记录，而宿主需等 hook 返回，多余注入只会拉长每次交互的耗时。
     * 判据沿用 hook 体系既有约定：工作进程带 CAPITALIST_WORKER_ID。
     */
    if (mapped === "on_idle" && !process.env.CAPITALIST_WORKER_ID) return 0;

    const event = impl.hook.parse(payload, args.event);
    // 先续心跳再判定：判定可能耗时或抛错，心跳不能跟着一起丢。
    MainGateway.of().touchWorkerHeartbeat();
    const result = HookDispatchGateway.of().dispatch(impl.hook, {...event, point: mapped}, HOOK_PORTS);

    if (result.stdout) process.stdout.write(result.stdout);
    return result.code;
  }
}
