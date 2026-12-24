/** 调度动作的唯一答复文案表：处理器里不出现面向用户的中文，拒绝理由与 `detail` 均从本表读取，动态值以具名参数传入。
 *  原文逐条照搬（不改标点措辞、不合并同义句）；下级模块返回的错误文案由下级负责、原样透传；`recordEvent` 的负载属记录字段，留在处理器。
 *  多片段答复的分隔符统一使用 `RECEIPT_JOIN`。 */

export const RECEIPT_JOIN = {bit: "｜"} as const;


// 诊断与修复共用一套句式，只有动词不同。
const ADHOC_VERB = {diagnose: "诊断", fix: "修复"} as const;


export type AdhocRole = keyof typeof ADHOC_VERB;


export const RECEIPTS = {
  guard: {
    stateUnreadable: "任务根状态不可读，指令未执行",
    // 下级未给出错误原因时的通用默认文案。
    unknownReason: "未知原因",
    // 取号锁未返回错误对象时的默认文案。
    idLock: "取号锁被占用",
  },

  pause: {
    // 写进 `pause.json` 的暂停原因，看板与状态行会显示。
    reason: (id: string) => `面板指令 ${id}`,
    // 三种结果各一句：门闩已落盘是共同前提，差别只在这次冻结了什么。
    done: {
      marked: (n: number) => `已暂停调度：${n} 条未结派单已置为暂停中；运行中的进程将在下一轮停止，恢复后按原状态继续`,
      idle: "已暂停调度：当前无未结派单，之后新建的派单先以暂停态入列，恢复调度后才开始运行",
      again: "已在暂停调度，状态未变；新建派单仍先以暂停态入列",
    },
  },

  pauseTasks: {
    // 答复：用于告知用户暂停了哪些任务，以及由哪个问题解除。
    done: (ask: string, n: number, tasks: readonly number[]) =>
      `等待 问${ask} 的答复，已暂停任务 ${tasks.map((x) => `#${x}`).join("、")}（${n} 条派单，保留并发名额）；答复后自动恢复`,
    reject: {
      noAsk: "无待答问题：仅需暂停若干任务时请在看板对应派单上暂停，或使用 `DO: pause` 暂停调度。",
      noTarget: "无可暂停的任务：被提问的任务已由提问挂起；需暂停其他任务请填写编号（`DO: pause-tasks #72`）或 `all`。",
    },
  },

  resume: {
    done: {
      had: "已恢复派单",
      idle: "未处于暂停状态，已置为恢复态",
    },
    reject: {
      bySupervisor: "恢复派单须由用户操作：监工不能自行解除暂停，请在看板点“恢复调度”。",
      // 下级未给出错误原因时的默认文案。
      clearFallback: "文件被占用",
      clearFailed: (error: string) =>
        `暂停状态未清除（${error}）：派单仍会被拒。稍后重试，或手动删除 .capitalist/pause.json。`,
    },
  },

  wake: {
    reject: {
      missingArg: "wake 缺少派单编号：写成 wake #12",
      notFound: (arg: string) => `未找到派单“${arg}”：确认任务编号后重试`,
      cannotWake: (id: string) => `派单 ${id} 无法唤醒：已完成、已关闭或不在暂停状态`,
    },
    done: (from: string, to: string) => `${from} 改为 ${to}，下一轮参与调度`,
  },

  setNext: {
    reject: {
      missing: "set-next 缺少内容：写成 set-next <一句话>",
      tooLong: "set-next 内容过长（上限 500 字）",
      writeConflict: "状态写入冲突，指令未生效，请重发一次",
    },
    done: (text: string) => `下一步：${text}`,
  },

  rebuild: {
    reject: {
      missing: "rebuild 缺少参数：写成 rebuild <lane> <gen> 或 rebuild all",
      badGen: "rebuild 的代次不是数字：写成 rebuild <lane> <gen>",
      failed: (error: string) => `重建失败：${error}`,
    },
    done: {
      one: (lane: string, gen: number) => `已重建 ${lane} 第 ${gen} 代摘要`,
      all: (ok: number, failed: number) => `全量重建完成：成功 ${ok} 代，失败 ${failed} 代`,
    },
  },

  cancel: {
    reject: {
      missingArg: "cancel 要写编号：`DO: cancel #<编号>`",
      noSuchNo: (no: number) => `不存在 #${no} 派单（编号见【任务编号表】）`,
      alreadyDone: (no: number, status: string) => `#${no} 已经结束（${status}），无需取消`,
    },
    done: (no: number, killed: boolean) => `已取消 #${no}${killed ? "（执行进程已结束）" : ""}，后续不再派发`,
  },

  amend: {
    reject: {
      missing: "amend 缺少内容：写成 amend <补充或更正的要求>",
      tooLong: "amend 内容过长（上限 4000 字）",
      outOfScope: (wantNo: number, curNo: number) =>
        `这条追加指向 #${wantNo}，不属本次对话的派单 #${curNo}；会话内追加只能改当前派单`,
      noDispatch: (no: number) => `#${no} 无派单记录：确认编号后重试，或新开派单`,
      missingNo: "这条追加缺少编号：正文前写 #编号（如 #1）",
      writeFailed: "追加内容写入失败：.capitalist 不可写",
      reopenFailed: (reason: string) =>
        `追加未能重开派单（${reason}）：原派单状态未改动，追加内容仍保留在记录中。`,
      // 目标派单已结束，且解析层未从用户原话中读出重新运行的意图：不擅自重开。
      batchSettled: (label: string) =>
        `目标派单${label ? ` ${label}` : ""}已结束，本次追加不触发重新运行；需要重新执行时在指令中说明，或用 redo 指定任务号`,
    },
    done: {
      reopened: (label: string) =>
        `已追加到派单${label ? ` ${label}` : ""}（原派单已终结，已开新派单，下一轮携带原上下文重新启动）`,
      live: (label: string, open: boolean) =>
        `已追加到进行中派单${label ? ` ${label}` : ""}（${open ? "尚未启动，启动时带入" : "运行中的进程会在下一个动作间隙获取"}）` +
        "；该进程收尾时用 --added 说明改动，复审按新规则验收",
    },
    log: {
      reopened: (id: string, status: string, freshId: string) =>
        `[监工] 追加的目标派单 ${id} 已终结（${status}），已开新派单 ${freshId} 以执行这条追加`,
    },
  },

  dispatch: {
    reject: {
      missing: "dispatch 缺少任务内容：写成 dispatch <要做什么>",
      tooLong: "dispatch 内容过长（上限 4000 字）",
      dup: (label: string) =>
        `已有进行中的派单${label ? ` ${label}` : ""}覆盖同一需求，本条未新建。需要重新运行时对该派单执行 capitalist retry。`,
      twin: (label: string) =>
        `已有进行中的派单${label ? ` ${label}` : ""}覆盖同一需求，本条未新建。补充或更正用 amend${label ? ` ${label}` : ""}；重新运行需先结束该派单。`,
      afterRefMissing: (tok: string) =>
        `AFTER 里的前置派单“${tok}”不在记录中：依赖关系不落数据就不生效。先派前置派单，或核对编号后重发。`,
      issueFailed: (msg: string) => `${msg}。未建派单，队列未改动，稍后重试即可。`,
    },
    merged: (label: string, tag: string, chars: number) =>
      `同类任务已在执行：本条并入派单${label ? ` ${label}` : ""}` + `（批次 ${tag}，累计 ${chars} 字），不新建进程`,
    mergeOverflow: (label: string, tag: string, chars: number, max: number) =>
      `同类进行中的派单${label ? ` ${label}` : ""}（批次 ${tag}）已经 ${chars} 字，` +
      `再加会超过 ${max} 字上限（上下文过长），另建一条派单。`,
    when: {
      now: "已立即执行：抢占槽位，运行中的派单退回队首",
      // 置顶失败：写明原因并说明当前按排队处理，避免立即执行标记静默消失。
      nowFailed: (reason: string) => `立即执行未生效：${reason}（本派单已建，按普通队列调度）`,
      parent: (node: string, why: string) =>
        `已挂到父节点 ${node} 下（${why}）：父节点完成前不会启动，不占并行槽位`,
      after: (deps: string) => `已登记依赖 ${deps}：前置派单全部完成前不会启动，不占并行槽位`,
      slot: "本轮启动进程",
      // 调度暂停时建派单照常，只是不启动进程；答复要如实说“等恢复”，不能说已执行。
      paused: "调度暂停中：已入队，恢复调度后执行",
      full: (busy: number, cap: number) => `当前 ${busy}/${cap} 个并行槽位已占用，槽位释放后按队列顺序启动`,
    },
    // `--now` 写在正文中间（不在指令开头或分类标签之后）：按正文保留，未按立即执行处理。
    nowMisplaced:
      "“--now”仅在指令开头或分类标签之后生效：本次未按立即执行处理，标记已作为正文保留",
    // 已按立即执行处理，正文里另有一处未解析的标记：如实说明，不当作正文内容悄悄留下。
    nowExtra: "正文里另有一处“--now”未识别：本次只按一处立即执行，多余标记已作为正文保留",
    log: {
      nowFailed: (reason: string) => `[监工] 立即执行标记未生效：${reason}（派单已创建，按普通队列调度）`,
    },
    done: (label: string, head: string, when: string) =>
      [`已入队 ${label}：${head}`, when].join(RECEIPT_JOIN.bit),
  },

  /** `diagnose` 与 `fix` 共用一套句式，动词由 {@link ADHOC_VERB} 选。 */
  adhoc: {
    reject: {
      missing: (role: AdhocRole) => `${role} 缺少内容：写成 ${role} <卡在哪>`,
      tooLong: (role: AdhocRole) => `${role} 内容过长（上限 4000 字）`,
      issueFailed: (msg: string) => `${msg}。未建派单，稍后重试即可。`,
    },
    title: (role: AdhocRole, head: string) => `${ADHOC_VERB[role]}：${head}`,
    done: (role: AdhocRole, id: string, session: string, head: string) =>
      `已建${ADHOC_VERB[role]}派单 ${id}（使用全新会话 ${session}，不占用并发名额）：${head}`,
  },

  reload: {
    done: (gen: number, before: number, after: number, reverify: number, pending: number) =>
      [`已落盘快照 gen ${gen}`, `上下文 ${before} -> ${after} 字`, `待复验 ${reverify} 片、继续做 ${pending} 片`].join(
        RECEIPT_JOIN.bit,
      ),
    failed: (err: string) => `重载失败：${err}`,
  },

  concurrency: {
    reject: {
      invalidArg: (arg: string) => `concurrency 需要正整数，收到“${arg || "（空）"}”`,
    },
    done: (n: number) => `并行度：${n}`,
  },

  queue: {
    reject: {
      missingArg: "queue 缺少派单编号（`DO: queue #03` 或直接写派单 id）",
      noSuchNo: (no: string) => `未找到 #${no} 对应的进行中派单：可能已结束或尚未建单`,
      notQueued: (arg: string) =>
        `派单 ${arg} 不在排队队列中：插队仅对未开始的派单有效。抢占运行中的派单用 promote。`,
    },
    done: "已插到队首：空出槽位后优先执行，运行中的进程不受影响",
  },

  promote: {
    reject: {
      missingArg: "promote 缺少派单编号（`DO: promote #03` 或直接写派单 id）",
      noSuchNo: (no: string) => `未找到 #${no} 对应的进行中派单：可能已结束或尚未建单`,
      notFound: (arg: string) => `未找到排队中的派单“${arg}”：确认该派单在【任务编号表】中且尚未开始`,
    },
    done: {
      preempt: "已腾出槽位，下一轮立即执行",
      queued: "已置顶，下一轮启动",
      behind: (id: string) => `立即执行派单 ${id} 仍在运行，本派单排在其后`,
      ahead: (n: number) => `越过 ${n} 个排队中的派单`,
      already: "重复置顶，已刷新到队首",
    },
  },

  redo: {
    reject: {
      missingNo: "重派要写任务号：`DO: redo #<任务号>`",
      dispatchNo: (label: string, no: number) =>
        `${label} 是派单号（某一次执行），不能作为重派参数；重派按任务号定位，写 DO: redo #${no}`,
      live: (no: number, id: string) =>
        `#${no} 正在执行（派单 ${id}），不重开。改规则用 amend #${no} <内容>；放弃该派单用 cancel #${no}`,
      noSettled: (no: number) => `无可重开的 #${String(no).padStart(2, "0")}，该任务无已结束的派单。`,
      reopenBusy: "重开未执行：取号锁被占用，请稍后重试。原派单状态未改动。",
      reopenFailed: (reason: string) =>
        `重开未执行（${reason}）：原派单不处于可重开的状态，或取号过程被中断。原派单状态未改动。`,
    },
    done: (label: string, nextLabel: string) => `已重开 ${label}：新派单 ${nextLabel}，下一轮调度启动`,
  },

  ask: {
    reject: {
      missing: "ask 缺少问题：写成 ask <一句话>",
      tooLong: "问题过长（上限 500 字）",
    },
    done: "已回答，见监工流",
    /**
     * 根据当前状态组织答复：取数在 `ask` 处理器完成，句式在本表定义；
     * `pause` 为 `null` 表示未暂停，`drain` 区分排空式停止与用户暂停。
     */
    answer: (v: {
      question: string;
      tick: number;
      parallel: number;
      inflight: number;
      rows: number;
      done: number;
      failed: number;
      roots: number;
      pause: { drain: boolean; reason: string } | null;
      asks: number;
      retries: Array<{ id: string; n: number }>;
      next: string;
    }): string => {
      const bits: string[] = [];
      bits.push(`第 ${v.tick} 轮调度`);
      bits.push(
        `并行 ${v.parallel}，进行中 ${v.inflight}，派单 ${v.rows} 条（完成 ${v.done}，失败 ${v.failed}），任务树 ${v.roots} 个根`,
      );
      // 排空式停止与用户暂停分开写：前者表示运行中的进程尚未停止，不能写成“进程已停”。
      bits.push(
        v.pause
          ? v.pause.drain
            ? `停止中（${v.pause.reason || "等待运行中的派单结束"}），不再派发新派单`
            : `调度暂停中（${v.pause.reason || "手动暂停"}），运行中的进程已停止，恢复后按原状态继续`
          : "派单未暂停",
      );
      if (v.asks) bits.push(`有 ${v.asks} 条待裁决问题（capitalist inbox）`);
      if (v.retries.length) {
        bits.push(`重派最多的分片：${v.retries.slice(0, 3).map((x) => `${x.id} ×${x.n}`).join("，")}`);
      }
      if (v.next) bits.push(`下一步：${v.next}`);

      return `${v.question.trim() ? `问：${v.question.trim()}｜` : ""}${bits.join("；")}。`;
    },
  },

  unknown: {
    action: (name: string) => `未知动作“${name}”：指令未执行，正确写法见帮助。`,
  },
} as const;

export class ReceiptsService {
  private static instance: ReceiptsService | null = null;

  static of(): ReceiptsService {
    return (ReceiptsService.instance ??= new ReceiptsService());
  }

  // 只替换 `{name}` 占位符，不做其他格式化。
  fill(template: string, values: Record<string, string | number>): string {
    return template.replace(/\{(\w+)\}/g, (_, k) => String(values[k] ?? ""));
  }
}
