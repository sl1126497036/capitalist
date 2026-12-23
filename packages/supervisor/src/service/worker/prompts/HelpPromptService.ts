export class HelpPromptService {
  private static instance: HelpPromptService | null = null;

  static of(): HelpPromptService {
    return (HelpPromptService.instance ??= new HelpPromptService());
  }

  /**
   * 申报与收尾段：受阻时怎么报、完成或失败怎么收尾。
   *
   * 首次派单与继续运行共用一份。`capitalist report` 仅接受派单 id，不接受进程 id；brief 文件与进程记录使用进程 id。
   */

  buildHelpBlock(dispatchId: string): string[] {
    return [
      "【六、受阻时如何申报】类型只从下面选，不另造词；类型会显示在申报卡上，用于区分两次申报：",
      `  capitalist notify question "<问题>" --needs decision   要求自相矛盾、优先级不明、是否应执行不明（界面：询问）`,
      `  capitalist notify stuck "<受阻原因、已尝试的措施>"        同一件事连续失败两次、找不到执行入口、报错含义不明（界面：受阻）`,
      `  capitalist notify authorize "<需要授权的范围与原因>" --needs decision   要越界（删数据、改发布配置、改他人负责的文件）（界面：授权）`,
      `  capitalist notify risk "<疑似越界原因>"                   可能越界但无法确定时先报备（界面：风险）`,
      `  capitalist notify quality "<未落实的部分>"              可交付但质量不足，须先如实申报（界面：质量）`,
      `  capitalist notify progress "<当前进度>"                 仅用于同步进度，不需要回复（界面：准备申报）`,
      "  申报发出后即等待答复，监工答复后标记为已答复；标记为「准备申报」的进度通报不等待答复。",
      "  监工会据此决定：继续、给出简要纠正、重派或转人工。",
      `  需要裁决、无法继续执行：使用 capitalist ask "<问题>" 后停止执行。问题先交监工处理，监工无法判断时再转用户；答复送达后继续。`,
      "",
      "【七、完成或失败】",
      `  完成：capitalist report ${dispatchId} done --note "<完成内容>" --evidence "<产出物路径、验证方式与结果>"`,
      `  无法完成：capitalist report ${dispatchId} failed --note "<受阻原因>"`,
      `  执行期间收到用户追加消息、经判断属于本派单的：在报告中附加 --added "<新增/更正了什么>"。`,
      `  这只是回报；要求是否成立由调度层确认，报告不改变本派单要求。`,
    ];
  }
}
