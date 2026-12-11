/**
 * 监工实例租约：`.capitalist/locks/<task>.lock`。
 * `supervisor.json` 只保留最后一次写心跳的监工，两个监工先后启动时先写者毫无察觉；租约将“谁占用该任务根”记录到独立文件中，
 * 后来者读到存活租约即拒绝启动，并给出持有者 pid 与启动时间。
 */

import {existsSync, mkdirSync, readdirSync, readFileSync} from "node:fs";
import {basename, join, resolve} from "node:path";
import {createHash} from "node:crypto";
import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {locks as locksLoc} from "../record/PathLayoutModel";
import {ProcessStore} from "../../domain/worker/ProcessStore";

// 租约记录：实例 id 区分同一文件的前后写者，心跳用于存活判定，状态在 running / superseded / released 之间流转。
export interface InstanceLease {
  // 实例 id：每次启动生成，用于区分“同一文件的前后写入者”。
  instance_id: string;
  // 持有者进程号。
  pid: number;
  // 启动时间（ISO），拒绝信息与接管事件均引用该时间。
  started_at: string;
  // 最近一次心跳（ISO），供展示。
  heartbeat_at: string;
  // 最近一次心跳（epoch 秒），用于存活判定。
  heartbeat_ts: number;
  // 存活判定窗口（秒）。租约自带窗口，读取方不必再依赖调度周期配置。
  stale_sec: number;
  status: "running" | "superseded" | "released";
  // 被接管时间（ISO），仅 superseded 时存在。
  superseded_at?: string;
  // 接管者的实例 id，仅 superseded 时存在。
  superseded_by?: string;
}

export interface LeaseStatus {
  // 当前持有者（心跳在窗口内的存活实例）；无则 null。
  holder: InstanceLease | null;
  // 仍占用进程的实例列表（状态 running 且 pid 存活，含心跳已超时的停滞实例）。
  instances: InstanceLease[];
  // 实例数。
  instance_count: number;
  // 持有者心跳年龄（秒）；无租约时为 -1。
  heartbeat_age_sec: number;
  // 实例数大于 1 时的告警文案；正常为 null。
  warn: string | null;
}

export class LeaseModel {
  private static instance: LeaseModel | null = null;

  static of(): LeaseModel {
    return (LeaseModel.instance ??= new LeaseModel());
  }


  // 锁目录：`<root>/.capitalist/locks`。
  locksDir(root: string): string {
    return locksLoc.dir(root);
  }


  // 文件名安全段：只保留字母数字与 `-` `_` `.`，其余替换为 `-`。
  private safeName(s: string): string {
    return s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "task";
  }


  // FNV-1a 短哈希：区分同名目录，避免两处同名任务根共用一把锁。
  private shortHash(s: string): string {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h.toString(16);
  }


  /**
   * 任务根对应的锁名 `<task>`。
   *
   * 取任务根目录名，拼接绝对路径的短哈希：不同位置的同名目录各有一把锁，互不冲突。
   */
  leaseTaskName(root: string): string {
    const abs = resolve(root);
    return `${this.safeName(basename(abs))}-${this.shortHash(abs.toLowerCase()).slice(0, 8)}`;
  }


  // 租约文件绝对路径：`<root>/.capitalist/locks/<task>.lock`。
  leasePath(root: string, task: string): string {
    return join(this.locksDir(root), `${this.safeName(task)}.lock`);
  }


  /**
   * 创建一条本进程的租约。存活判定窗口下限 30 秒，容忍调度抖动，避免将存活实例误判为失效。
   * @param instanceId 实例 id；省略时按时间与随机数生成。
   */
  newInstanceLease(
    pid: number,
    staleSec: number,
    instanceId = `I-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
  ): InstanceLease {
    const now = new Date().toISOString();
    return {
      instance_id: instanceId,
      pid,
      started_at: now,
      heartbeat_at: now,
      heartbeat_ts: Date.now() / 1000,
      stale_sec: Math.max(Math.floor(staleSec), 30),
      status: "running",
    };
  }


  /**
   * 读租约。
   *
   * @returns 文件缺失、JSON 损坏或字段不完整时返回 null，调用方按“无租约”处理。
   */
  readLease(root: string, task: string): InstanceLease | null {
    const rec = JsonFileUtils.of().readJson<InstanceLease | null>(this.leasePath(root, task), null);
    if (!rec || typeof rec !== "object") return null;
    if (typeof rec.instance_id !== "string" || typeof rec.pid !== "number") return null;
    if (typeof rec.heartbeat_ts !== "number") return null;
    return rec;
  }


  /**
   * 写租约。锁目录不存在时先创建。
   *
   * @throws 目录或文件无法写入时抛出，调用方需自行处理。
   */
  writeLease(root: string, task: string, lease: InstanceLease): void {
    mkdirSync(this.locksDir(root), {recursive: true});
    JsonFileUtils.of().writeJson(this.leasePath(root, task), lease);
  }


  /**
   * 刷新租约心跳。仅当租约仍属于本实例时才刷新：接管后旧实例的心跳写入会被拒绝，
   * 不会覆盖接管者的租约。
   */
  touchLease(root: string, task: string, instanceId: string): void {
    const cur = this.readLease(root, task);
    if (!cur || cur.instance_id !== instanceId) return;
    this.writeLease(root, task, {
      ...cur,
      heartbeat_at: new Date().toISOString(),
      heartbeat_ts: Date.now() / 1000,
    });
  }


  /**
   * 租约是否存活：状态 `running`、持有者进程仍在、心跳在窗口内。进程仍在但心跳超出窗口不算存活，
   * 接管前须将其标记为 `superseded` 并记录事件。
   */
  leaseAlive(lease: InstanceLease, nowSec = Date.now() / 1000): boolean {
    if (lease.status !== "running") return false;
    if (!ProcessStore.of().pidAlive(lease.pid)) return false;
    return nowSec - lease.heartbeat_ts <= (lease.stale_sec > 0 ? lease.stale_sec : 90);
  }


  /**
   * 汇总本任务的实例租约状态。
   *
   * 扫描锁目录里属于本任务的全部租约文件（`<task>.lock` 与 `<task>.*.lock` 残留也计入），实例数按“状态 running 且进程存活”统计。多于一个表明多个监工实例同时持有该任务根，会造成重复派单和重复启动进程，必须告警。
   */
  instanceLeaseStatus(root: string, task: string): LeaseStatus {
    const dir = this.locksDir(root);
    const prefix = `${this.safeName(task)}.`;
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((n) => n.endsWith(".lock") && (n === `${this.safeName(task)}.lock` || n.startsWith(prefix)));
    } catch {
      files = [];
    }

    const nowSec = Date.now() / 1000;
    const leases: InstanceLease[] = [];
    for (const name of files) {
      const rec = JsonFileUtils.of().readJson<InstanceLease | null>(join(dir, name), null);
      if (!rec || typeof rec.instance_id !== "string" || typeof rec.pid !== "number") continue;
      if (rec.status !== "running" || !ProcessStore.of().pidAlive(rec.pid)) continue;
      leases.push(rec);
    }
    leases.sort((a, b) => b.heartbeat_ts - a.heartbeat_ts);

    const holder = leases.find((l) => nowSec - l.heartbeat_ts <= (l.stale_sec > 0 ? l.stale_sec : 90)) ?? null;
    const age = holder ? Math.max(0, Math.round(nowSec - holder.heartbeat_ts)) : -1;
    const warn =
      leases.length > 1
        ? `发现 ${leases.length} 个存活实例（${leases.map((l) => `pid ${l.pid}`).join("、")}），同根多监工会重复派单，请保留一个并停止其余实例`
        : null;
    return {
      holder,
      instances: leases,
      instance_count: leases.length,
      heartbeat_age_sec: age,
      warn,
    };
  }
}
