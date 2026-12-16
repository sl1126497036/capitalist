// 工作进程等待提问受理时的纯状态判定：监工答复、转用户、问题关闭分别决定命令是否结束等待。

import {INBOX_STATUS, type InboxRecord} from "../../model/dispatch/InboxModel";

export type AskWaitState =
  | "waiting_supervisor"
  | "waiting_user"
  | "answered"
  | "closed";

export interface AskWaitSnapshot {
  state: AskWaitState;
  answerText: string;
  outcome: string;
}

const CLOSED_STATUSES = new Set<string>([INBOX_STATUS.superseded]);

export class AskWaitRules {
  private static instance: AskWaitRules | null = null;

  static of(): AskWaitRules {
    return (AskWaitRules.instance ??= new AskWaitRules());
  }

  snapshot(rows: readonly InboxRecord[], askId: string): AskWaitSnapshot {
    const id = String(askId ?? "");
    const ask = rows.find((r) => r.type === "ask" && String(r.id) === id);
    if (!ask || CLOSED_STATUSES.has(String(ask.status))) {
      return {state: "closed", answerText: "", outcome: ""};
    }

    // 答复结论由 AnswerService 写入。监工快车道与用户答复判定完成后都走这里，避免轮询进程自行解释答复。
    const answer = [...rows]
      .reverse()
      .find(
        (r) =>
          r.type === "answer" &&
          String(r.qid ?? "") === id &&
          r.status !== INBOX_STATUS.superseded &&
          Boolean(r.outcome),
      );
    if (answer) {
      return {
        state: "answered",
        answerText: String(answer.text ?? ""),
        outcome: String(answer.outcome ?? ""),
      };
    }

    // 旧问题没有 to 字段，按直接面向用户处理；工作进程新提出的问题会显式写成 supervisor。
    if (String(ask.to ?? "user") === "user") {
      return {state: "waiting_user", answerText: "", outcome: ""};
    }
    return {state: "waiting_supervisor", answerText: "", outcome: ""};
  }
}
