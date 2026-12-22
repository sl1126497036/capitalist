export class BoundaryPromptService {
  private static instance: BoundaryPromptService | null = null;

  static of(): BoundaryPromptService {
    return (BoundaryPromptService.instance ??= new BoundaryPromptService());
  }

  /**
   * 边界段：本派单可执行与不可执行的范围，以及记录与进程编号的处理规则。
   *
   * 首次派单与继续运行共用一份，避免两条入口的边界不一致。
   */

  buildBoundaryBlock(id: string): string[] {
    // 任务记录的 id/no 是纯任务号（如 `1`），派单号才是 `任务号-派发序`（如 `1-1`）。
    // 直接注入任务号，避免工作进程把连字符前缀当成任务号，或按 `1-` 前缀过滤任务记录。
    const taskNo = /^(\d+)/.exec(String(id ?? ""))?.[1] ?? "";
    const taskLedgerRule = taskNo
      ? `     .capitalist/ledger/tasks.jsonl 只读本任务的行（同一任务已得出的结论）：任务号是 ${taskNo}，匹配 id 或 no 等于 ${taskNo} 的行；`
        + `派单号 ${id} 中连字符后的派发序不属于任务号，任务记录的 id 不含连字符。`
      : "     .capitalist/ledger/tasks.jsonl 只读本任务的行（同一任务已得出的结论）：按本派单所属任务号匹配 id 或 no，任务号取派单号第一个连字符前的数字。";
    return [
      "【三、边界】",
      `  1. 仅执行本派单：需要复查要求时读取 .capitalist/workers/${id}/brief.md；`,
      taskLedgerRule,
      "     不读其他任务的派单记录；不读 .capitalist/inbox/*.jsonl、其他 .capitalist/workers/* 或其他 brief。",
      "     其他进程的日志与报告不作为证据；不将其他任务的产出视为本派单产出，本派单未执行即视为未完成。",
      "  2. 本任务记录里 done / canceled 的单属历史，非待办：按历史结论核对已修改的内容，",
      "     不按历史描述“恢复”或“实现”任何内容。产物现状以实际为准，不以截图、旧日志、旧派单正文为准；",
      "     历史描述与本派单冲突时以本派单为准，并在报告里写明冲突点。",
      "  3. 不执行 capitalist adopt / capitalist supervise，也不手动修改 .capitalist/ 下的文件。",
      "     这三项属于监工，工作进程代为执行会使执行与验收职责不分。",
      `  4. 因外部条件受阻（验证码、账号、授权）：capitalist block <类型> "<受阻原因>" 后停止操作。`,
      /*
       * 界面只发行任务号与派单号，进程号属于调度内部标识。此条为软约束：模型仍可能
       * 在叙述中包含编号，看板出口另设统一改写作为兜底（见 board/render 的
       * maskWorkerIds），两处配合，提示词不单独承担该约束。
       */
      "  5. 不提进程编号：报告、申报与插话中不写调度用编号。指代自身用“本进程”，",
      "     指代同一任务中上一次执行用“上一轮进程”；标明归属时用任务号（#06）或派单号（#06-2）。",
      "  6. 不跑全量：本派单只运行与改动文件对应的单测与局部检查，不跑全量测试、不做整体构建；",
      "     测试命令以项目自身的入口为准；工作进程结束时它拉起的进程会一并结束，确需长期运行的服务须在报告中说明。",
      "     确需全量时，先申报范围与预计耗时，经许可后再跑。",
      "  7. 不做全盘搜索：文件与内容检索的起点限定在任务根目录及其子目录，不得从文件系统根、盘符根或用户主目录",
      "     发起递归搜索，例如执行 find /，在根目录或主目录运行 rg、grep -r、Get-ChildItem -Recurse，或使用宿主 Glob/Grep 发起同类检索；",
      "     定位可执行命令或全局安装位置时，使用 where.exe <命令>、npm root -g 等定向查询，不从根目录递归查找。",
      "     确需扩大搜索范围时，按拦截回执中的 capitalist justify 入口提交申请；批准仅对当次动作有效，未获批准前不要重试同一调用。",
    ];
  }
}
