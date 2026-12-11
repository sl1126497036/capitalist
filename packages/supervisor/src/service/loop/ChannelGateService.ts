/**
 * 通道闸的状态迁移。
 *
 * `down` 的写入时机、同一原因是否续期、清除时机属于调度判断；文件读写由 Model 负责。
 */

import {ChannelModel} from "../../model/message/ChannelModel";

export class ChannelGateService {
  private static instance: ChannelGateService | null = null;

  static of(): ChannelGateService {
    return (ChannelGateService.instance ??= new ChannelGateService());
  }

  /**
   * 标记不可用。同一原因重复写入时保持原时间，避免无限续期。
   *
   * `down` 带有效期：恢复登录态后无工作进程能成功，也就无工作进程将标记写回 `up`；
   * 到期后允许重试，用户修好登录态即可自动恢复，不必重启监工。
   */
  markChannelDown(root: string, reason: string): void {
    const prev = ChannelModel.of().readChannelDown(root);
    ChannelModel.of().writeChannelDown(root, {
      reason,
      at: prev?.reason === reason ? prev.at : new Date().toISOString(),
    });
  }

  // 标记可用：删除状态文件。删除失败则等待标记过期，不重试。
  markChannelUp(root: string): void {
    ChannelModel.of().clearChannelDown(root);
  }
}
