export class ApplyPromptService {
  private static instance: ApplyPromptService | null = null;

  static of(): ApplyPromptService {
    return (ApplyPromptService.instance ??= new ApplyPromptService());
  }

  /**
   * 交付生效段：产出物是否需要在运行环境生效，由派单指定。
   *
   * 工作进程不自行重启或重载任何承载进程，也不因未重启判为未完成。
   */

  // “交付生效”约束：交付以派单要求的产出物为准；产出物是否需在某个运行环境生效、由谁重启或重载，均由派单指定。工作进程不自行重启或重载任何承载进程，也不因未重启判为未完成。
  buildApplyBlock(): string[] {
    return [
      "【五、交付生效】交付以派单要求的产出物为准；产出物是否需在某个运行环境生效、由谁重启或重载，均由派单明确指定：",
      "  1. 派单指定重启或重载时，按其指定的对象与方式执行，并在收尾报告写明结果。",
      "  2. 派单未指定时，不自行重启或重载任何承载进程；收尾报告如实说明产出物已落盘、尚未重载。",
      "  3. 不预设任务根是代码项目；未重启或重载不作为未完成处理。",
    ];
  }
}
