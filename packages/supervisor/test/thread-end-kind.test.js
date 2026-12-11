/**
 * 结束码判定：一张单是什么结局只读派单记录，进程状态只说明进程怎么没的。
 *
 * 这里的组合正是过去界面显示不一致的根源：exited 既可能是已完成、已取消，也可能是
 * 判定失败放弃重派、等裁决或等重派，按进程状态猜必然出错。
 */

const test = require("node:test");
const assert = require("node:assert");

const {ThreadBucketService} = require("../dist/service/board/thread/ThreadBucketService.js");

const S = ThreadBucketService.of();
const row = (over) => ({id: "1-1", at: "", action: "", status: "open", ...over});

test("结束码只读派单记录", () => {
  const cases = [
    ["done 一律已完成", row({status: "done"}), "exited", "done"],
    ["canceled 一律已取消", row({status: "canceled"}), "canceled", "canceled"],
    [
      "failed 且放弃重派是异常",
      row({status: "failed", retry_verdict: "give_up", retry_why: "登录状态无效"}),
      "exited",
      "failed",
    ],
    ["failed 且已判重试等重派", row({status: "failed", retry_verdict: "retry"}), "exited", "retry"],
    ["failed 且已重启等同重试", row({status: "failed", retry_verdict: "respawned"}), "exited", "retry"],
    ["failed 且交裁决层待裁决", row({status: "failed", retry_verdict: "pending"}), "exited", "judging"],
    /* 卡点未消除是结论，并非“仍在裁决中”：按失败收尾，理由写明卡点。 */
    ["failed 且卡点未消除", row({status: "failed", retry_verdict: "hold"}), "exited", "failed"],
    ["reported 等监工答复", row({status: "reported"}), "running", "judging"],
    ["review 等复核", row({status: "review"}), "exited", "judging"],
    /* 暂停冻结的是一张正在上报的单，暂停优先于记录里的中间态。 */
    ["reported 被暂停仍是暂停", row({status: "reported"}), "paused", ""],
    ["claimed 且进程已退等重派", row({status: "claimed"}), "exited", "retry"],
    ["claimed 且进程异常等重派", row({status: "claimed"}), "failed", "retry"],
    ["claimed 且进程在跑未结束", row({status: "claimed"}), "running", ""],
    ["进程已收工而派单未结等验收", row({status: "claimed"}), "done", "judging"],
    ["open 且进程已退等重派", row({status: "open"}), "exited", "retry"],
    ["无派单记录不猜结局", undefined, "failed", ""],
  ];
  for (const [name, d, threadStatus, want] of cases) {
    assert.strictEqual(S.endKindOf(d, threadStatus), want, name);
  }
});

test("结局说明：只有失败与等待重派带理由", () => {
  assert.strictEqual(
    S.endReasonOf(row({status: "failed", retry_why: "登录状态无效", note: "丢弃"}), "failed"),
    "登录状态无效",
  );
  assert.strictEqual(
    S.endReasonOf(row({status: "failed", retry_why: "", note: "账号过期"}), "failed"),
    "账号过期",
    "没有裁决理由时回落到记录说明",
  );
  assert.strictEqual(
    S.endReasonOf(row({status: "failed", retry_verdict: "retry", retry_why: "再试一轮"}), "retry"),
    "再试一轮",
  );
  assert.strictEqual(S.endReasonOf(row({status: "done"}), "done"), "");
  assert.strictEqual(
    S.endReasonOf(row({status: "canceled", note: "监工作废"}), "canceled"),
    "",
    "操作人已由 by 表达，取消不再复述说明",
  );
  assert.strictEqual(
    S.endReasonOf(row({status: "reported", note: "上报后长时间无人裁决，退回排队"}), "judging"),
    "",
    "等裁决不接该派单的旧说明，否则读成“待裁决（退回排队）”",
  );
});

test("分桶：失败归异常，等裁决单独一档，等重派归排队", () => {
  assert.strictEqual(S.bucketOfEnd("done"), "done");
  assert.strictEqual(S.bucketOfEnd("canceled"), "canceled");
  assert.strictEqual(S.bucketOfEnd("failed"), "bad");
  assert.strictEqual(S.bucketOfEnd("judging"), "review", "等监工给结论，与排队等名额不是同一件事");
  assert.strictEqual(S.bucketOfEnd("retry"), "queue");
  assert.strictEqual(S.bucketOfEnd(""), "", "没有结局时不参与分桶");
  /* 没有派单记录可查时按异常显示，不再把 exited 视为已完成。 */
  assert.strictEqual(S.bucketOfStatus("exited"), "bad");
  assert.strictEqual(S.bucketOfStatus("paused"), "paused");
});
