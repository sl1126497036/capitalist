/** 通道状态：宿主登录态是否可用。工作进程因登录态失败时写 `down`，调度层据此停止派单；未写入则每轮重复派单失败。
 *  `down` 带有效期（恢复后无人能写回 `up`，到期自动放行）。写入与清除时机由 `ChannelGateService` 负责。 */

import {existsSync, readFileSync, rmSync, writeFileSync} from "node:fs";


import {runtime as runtimeLoc} from "../record/PathLayoutModel";


// 本文件的阈值。调参只改此处。
const LIMITS = Object.freeze({
  // down 记录的有效期。超过后按未知处理，允许再次尝试。
  downTtlMs: 5 * 60_000,
});


export interface ChannelDown {
  reason: string;
  at: string;
}

export class ChannelModel {
  private static instance: ChannelModel | null = null;

  static of(): ChannelModel {
    return (ChannelModel.instance ??= new ChannelModel());
  }

  // 通道状态文件。运行时热状态，落在 `runtime/` 下，随任务根一并清除。
  channelFile(root: string): string {
    return runtimeLoc.channel(root);
  }

  // 当前是否处于不可用状态。过期记录按可用处理。
  readChannelDown(root: string): ChannelDown | null {
    const file = ChannelModel.of().channelFile(root);
    if (!existsSync(file)) return null;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      if (raw.ok !== false) return null;
      const at = String(raw.at ?? "");
      const ts = Date.parse(at);
      if (Number.isFinite(ts) && Date.now() - ts > LIMITS.downTtlMs) return null;
      return {reason: String(raw.reason ?? ""), at};
    } catch {
      return null;
    }
  }

  // 整份写入 `down`。时间由调用方给出：同一原因是否续期由调度层判断。
  writeChannelDown(root: string, state: ChannelDown): void {
    try {
      writeFileSync(ChannelModel.of().channelFile(root), `${JSON.stringify({ok: false, ...state}, null, 2)}\n`, "utf8");
    } catch {
      // 写入失败时闸失效，按无记录处理：宁可多派一次，也不因写入失败中断调度。
    }
  }

  // 删除状态文件（标记恢复）。删除失败时保留记录，五分钟后自动失效。
  clearChannelDown(root: string): void {
    const file = ChannelModel.of().channelFile(root);
    if (!existsSync(file)) return;
    try {
      rmSync(file, {force: true});
    } catch {
      // 同上
    }
  }
}
