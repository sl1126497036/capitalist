// 答复结论：用户对一条裁决问题的答复有哪几种落地方式。仅作判定，不读写记录。

// 结论词表。动作名同时是模型输出的动作名与落地方的分派键，改一处即改全链路。
export const ANSWER_OUTCOME = Object.freeze({
  // 用户放弃当前事项：结束该派单，不再重派。
  discard: "discard",
  // 用户的答复是对本派单的补充或纠正：作为要求送达工作进程继续执行。
  instruct: "instruct",
  // 答复不足以决定：继续向用户提问。
  wait: "wait",
} as const);

export type AnswerOutcome = (typeof ANSWER_OUTCOME)[keyof typeof ANSWER_OUTCOME];


// 一条已作答、尚未落地的答复。
export interface PendingAnswer {
  qid: string;
  text: string;
  // 答复方：`user` 进入判定，`supervisor` 直接当指令送达。
  by: string;
  choice: string;
  // 答复时间（秒），按作答先后排序。
  at: number;
}


// 答复行的只读视图。域层只读取下述字段，不依赖记录的完整结构。
export interface AskAnswerRow {
  type?: string;
  status?: string;
  qid?: string;
  text?: string;
  by?: string;
  choice?: string;
  at_ts?: number;
  // 落地结论；有值表示已执行，不再参与判定。
  outcome?: unknown;
}


// 同一派单连续追问的上限。达到后按 instruct 落地：继续追问只是换个措辞询问同一事项。
const WAIT_LIMIT = 2;

const SUPERSEDED = "superseded";


export class AskAnswerRules {
  private static instance: AskAnswerRules | null = null;

  static of(): AskAnswerRules {
    return (AskAnswerRules.instance ??= new AskAnswerRules());
  }

  // 模型给出的动作名是否为本类结论；未声明的名字一律丢弃，不按字面推断。
  outcomeOf(name: string): AnswerOutcome | null {
    const key = String(name ?? "").trim();
    const known = Object.values(ANSWER_OUTCOME) as readonly string[];
    return known.includes(key) ? (key as AnswerOutcome) : null;
  }

  /**
   * 是否还能继续追问。
   *
   * 轮次按本派单已追问的次数计（从 1 起）；传入 0 表示本次尚未追问。
   */
  canWait(round: number): boolean {
    return Math.trunc(Number(round) || 0) < WAIT_LIMIT;
  }

  // 结论的中文说明，监工消息流与界面共用；未知结论按送达说明。
  outcomeLabel(name: string): string {
    if (name === ANSWER_OUTCOME.discard) return "放弃该派单，已结束";
    if (name === ANSWER_OUTCOME.wait) return "尚无法确定下一步，已再次追问";
    return "按答复继续执行";
  }

  /**
   * 已作答、尚未落地的答复，每个问题只取最新一条，按作答先后返回。
   *
   * 结论写在答复行上：写入了结论的答复不再回到判定，避免同一答复被执行两次。
   */
  pendingOf(rows: readonly AskAnswerRow[]): PendingAnswer[] {
    const latest = new Map<string, AskAnswerRow>();
    for (const r of rows) {
      if (r.type !== "answer" || r.status === SUPERSEDED || r.outcome) continue;
      latest.set(String(r.qid ?? ""), r);
    }
    const out: PendingAnswer[] = [];
    for (const [qid, r] of latest) {
      if (!qid) continue;
      out.push({
        qid,
        text: String(r.text ?? ""),
        by: String(r.by ?? ""),
        choice: String(r.choice ?? ""),
        at: Number(r.at_ts ?? 0),
      });
    }
    return out.sort((a, b) => a.at - b.at);
  }
}
