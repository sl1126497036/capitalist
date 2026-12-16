// 提问后退出的判定：只把“工作进程主动结束当前回合”识别为等待答复，不吞掉其他退出故障。

export interface AskExitSignal {
  exitCode: number | null;
  // 退出回调到达前，worker 记录是否仍处于运行态。被监工判停、让位或回收的进程会先写成终态。
  workerActive: boolean;
  stopReason?: string | undefined;
  // 本次进程最近一次登记的问题，由 capitalist ask 写入 worker 记录。
  recordedAskId?: string | undefined;
  // 派单当前仍开放或答复尚未落地的问题。
  currentAskId?: string | undefined;
  // 问题已转用户或正在等待用户答复后的判定；监工短链路受理期间不按人工挂起处理。
  awaitingUser?: boolean;
}

export function canHibernateAfterAskExit(signal: AskExitSignal): boolean {
  const recordedAskId = String(signal.recordedAskId ?? "");
  const currentAskId = String(signal.currentAskId ?? "");
  return (
    signal.exitCode === 0 &&
    signal.workerActive &&
    !String(signal.stopReason ?? "") &&
    Boolean(recordedAskId) &&
    recordedAskId === currentAskId &&
    signal.awaitingUser === true
  );
}
