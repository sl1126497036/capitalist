/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DirectiveRefRules} = require("../dist/model/rules/DirectiveRefRules.js");
const {DirectivesService} = require("../dist/service/loop/DirectivesService.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-dirmatch-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(base, ".capitalist", _d), {recursive: true});
  RootInitModel.of().createTaskRoot({target: "插话匹配测试", policySpec: "minimal", root: base});
  return base;
}

function seed(root, row) {
  DispatchWriteModel.of().appendDispatch(root, {
    at: new Date().toISOString(),
    stage: "S0",
    shard: "",
    action: `做 ${row.id}`,
    status: "done",
    lineage: row.id,
    ...row,
  });
}

test("target 指向同链的中途派单：重派生成的新派单仍能领取这条消息", () => {
  const root = sandbox();
  /* 一条链：D-chain（首）-> D-mid（中途被重派掉）。消息挂在 D-mid 上。 */
  seed(root, {id: "D-chain", lineage: "D-chain"});
  seed(root, {id: "D-mid", lineage: "D-chain"});

  DirectivesService.of().appendDirective(root, {text: "改跳过卡点的提示词", target: "D-mid", stage: "S0"});

  const taken = DirectivesService.of().claimDirectives(root, {
    shard: "",
    stage: "S0",
    dispatchId: "D-new",
    lineage: "D-chain",
  });
  assert.equal(taken.length, 1, "同链中途派单上的插话应能由新派单领取");
  assert.equal(taken[0].text, "改跳过卡点的提示词");
});

test("target 指向其他链：任何派单都无法领取（串台是本通道必须根除的问题）", () => {
  const root = sandbox();
  seed(root, {id: "D-chain", lineage: "D-chain"});
  seed(root, {id: "D-other", lineage: "D-other"});

  DirectivesService.of().appendDirective(root, {text: "这句是说给另一条链的", target: "D-other", stage: "S0"});

  const taken = DirectivesService.of().claimDirectives(root, {
    shard: "",
    stage: "S0",
    dispatchId: "D-new",
    lineage: "D-chain",
  });
  assert.equal(taken.length, 0, "其他链的插话不得由目标派单领取");
});

test("target 为目标派单：直接命中，无需沿链查找", () => {
  const root = sandbox();
  seed(root, {id: "D-chain", lineage: "D-chain"});
  DirectivesService.of().appendDirective(root, {text: "本单的补充内容", target: "D-chain", stage: "S0"});

  const taken = DirectivesService.of().claimDirectives(root, {
    shard: "",
    stage: "S0",
    dispatchId: "D-chain",
    lineage: "D-chain",
  });
  assert.equal(taken.length, 1);
});

test("thread 为会话键时按会话认领：重派更换进程后仍归属目标会话", () => {
  const root = sandbox();
  seed(root, {id: "D-chain", lineage: "D-chain"});
  /* 看板落的形状：lane 是线程键，thread 不写。 */
  DirectivesService.of().appendDirective(root, {text: "收到没", lane: "s0/xchain", stage: "S0"});

  const taken = DirectivesService.of().claimDirectives(root, {
    shard: "",
    stage: "S0",
    dispatchId: "D-new",
    lineage: "D-chain",
    lane: "s0/xchain",
  });
  assert.equal(taken.length, 1, "会话上的插话应能由目标会话的新进程领取");
});

test("会话不匹配即不认领：其他会话的插话不会被目标会话认领", () => {
  const root = sandbox();
  seed(root, {id: "D-chain", lineage: "D-chain"});
  DirectivesService.of().appendDirective(root, {text: "别的线程说的", lane: "s0/a", stage: "S0"});

  const taken = DirectivesService.of().claimDirectives(root, {
    shard: "",
    stage: "S0",
    dispatchId: "D-new",
    lineage: "D-chain",
    lane: "s0/b",
  });
  assert.equal(taken.length, 0);
});

test("thread 为进程 id 时仅认指定进程：进程退出即作废，不转交其他进程", () => {
  const root = sandbox();
  seed(root, {id: "D-chain", lineage: "D-chain"});
  DirectivesService.of().appendDirective(root, {text: "说给某一台进程的私话", thread: "2-P1", stage: "S0"});

  const other = DirectivesService.of().claimDirectives(root, {
    shard: "",
    stage: "S0",
    dispatchId: "D-new",
    lineage: "D-chain",
    workerId: "3-P2",
    lane: "s0/xchain",
  });
  assert.equal(other.length, 0, "进程 id 形状的插话不得被其他进程领取");

  const mine = DirectivesService.of().claimDirectives(root, {
    shard: "",
    stage: "S0",
    dispatchId: "D-new",
    lineage: "D-chain",
    workerId: "2-P1",
    lane: "s0/xchain",
  });
  assert.equal(mine.length, 1, "发起进程匹配时应认领");
});

test("旧记录只在 thread 里写会话键：按会话认领", () => {
  const root = sandbox();
  seed(root, {id: "D-chain", lineage: "D-chain"});
  /* 直接落一条老形状：thread 里是线程键，没有 lane。 */
  DirectivesService.of().appendDirective(root, {text: "老形状的线程话", thread: "u1/main", stage: "S0"});

  const taken = DirectivesService.of().claimDirectives(root, {
    shard: "",
    stage: "S0",
    dispatchId: "D-new",
    lineage: "D-chain",
    lane: "u1/main",
  });
  assert.equal(taken.length, 1, "历史数据无需迁移亦可领取");
});

test("会话键规则与看板一致：有分片用分片，无分片用派生链尾号", () => {
  assert.equal(DirectiveRefRules.of().laneKeyOf({shard: "ui", lineage: "D-abc"}), "ui");
  assert.equal(DirectiveRefRules.of().laneKeyOf({shard: "", lineage: "D-mw01lmdixjs"}), "xmdixjs");
  assert.equal(DirectiveRefRules.of().laneKeyOf({id: "D-abcdef123456"}), "x123456");
  /* 派生链优先于 id：同一链上不同派单必须归入同一个键，否则重派后会更换线程。 */
  assert.equal(DirectiveRefRules.of().laneKeyOf({lineage: "D-zzzzzz999999", id: "D-other"}), "x999999");
  assert.equal(DirectiveRefRules.of().laneKeyOf({shard: null, lineage: ""}), "main");
});

const {appendFileSync} = require("node:fs");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
const noop = () => {
};

function rowOf(root, id) {
  return DispatchReadsModel.of().readDispatches(root).find((d) => String(d.id) === id);
}

test("悬空追加回收：失败派单挂有追加时置回 open，并清除终止痕迹", () => {
  const root = sandbox();
  seed(root, {id: "D-chain", lineage: "D-chain"});
  seed(root, {
    id: "D-last",
    lineage: "D-chain",
    status: "failed",
    retry_verdict: "give_up",
    retry_why: "上一轮判过不再重试",
    done_at: new Date(Date.now() - 5_000).toISOString(),
  });
  DirectivesService.of().appendDirective(root, {text: "这条没人读过", target: "D-last", stage: "S0"});

  __testing.rescueOrphanDirectives(root, noop);

  /* 重开是新增一条派单记录（新 id、attempt+1），原单保留 failed 原貌。 */
  const after = DispatchReadsModel.of().readDispatches(root)
    .find((d) => String(d.lineage ?? d.id) === "D-chain" && d.status === "open" && d.id !== "D-chain");
  assert.ok(after, "挂着追加的失败派单必须被重开成一条新派单");
  assert.notEqual(after.id, "D-last");
  assert.equal(after.retry_verdict, undefined, "残留 give_up 会阻断重派");
  assert.equal(after.done_at, undefined, "done_at 若保留会被视为已结束");
  assert.match(String(after.note), /未读的用户追加/, "note 须说明重新激活的原因");
});

test("悬空追加回收：链上仍有进行中派单时不回收（由链上派单自行领取）", () => {
  const root = sandbox();
  seed(root, {id: "D-chain", lineage: "D-chain"});
  seed(root, {id: "D-live", lineage: "D-chain", status: "claimed"});
  DirectivesService.of().appendDirective(root, {text: "等这一单领", target: "D-live", stage: "S0"});

  __testing.rescueOrphanDirectives(root, noop);

  assert.equal(rowOf(root, "D-live").status, "claimed", "进行中的派单不得被回收流程触及");
});

test("悬空追加回收：每轮仅回收一条链，不一次拉起多个进程", () => {
  const root = sandbox();
  /* 时刻提前 5 秒：追加必须晚于失败时刻才回收，同毫秒会触发“追加早于失败”跳过。 */
  seed(root, {id: "D-a", lineage: "D-a", status: "failed", at: new Date(Date.now() - 5_000).toISOString()});
  seed(root, {id: "D-b", lineage: "D-b", status: "failed", at: new Date(Date.now() - 5_000).toISOString()});
  DirectivesService.of().appendDirective(root, {text: "链 A 的追加", target: "D-a", stage: "S0"});
  DirectivesService.of().appendDirective(root, {text: "链 B 的追加", target: "D-b", stage: "S0"});

  __testing.rescueOrphanDirectives(root, noop);

  /* 重开为新增一条派单记录（原单保持 failed），每轮只救一条链。 */
  const reopened = ["D-a", "D-b"].map((chain) =>
    DispatchReadsModel.of().readDispatches(root)
      .filter((d) => String(d.lineage ?? d.id) === chain && d.status === "open" && d.id !== chain).length,
  );
  assert.equal(reopened.filter((n) => n > 0).length, 1, "每轮仅回收一条链，其余留待下一轮");
});

test("悬空追加回收：用户取消的派单不被自动拉起", () => {
  /* 取消是用户的明确意图，监工不得因“仍有消息未读”而将其重新打开。 */
  const root = sandbox();
  seed(root, {id: "D-closed", lineage: "D-closed", status: "canceled", by: "user"});
  DirectivesService.of().appendDirective(root, {text: "取消之后补的话", target: "D-closed", stage: "S0"});

  __testing.rescueOrphanDirectives(root, noop);

  assert.equal(rowOf(root, "D-closed").status, "canceled", "用户取消的派单必须保持取消");
});

test("悬空追加回收：正常完成的派单也不被自动拉起", () => {
  const root = sandbox();
  seed(root, {id: "D-done", lineage: "D-done", status: "done"});
  DirectivesService.of().appendDirective(root, {text: "完成之后补的话", target: "D-done", stage: "S0"});

  __testing.rescueOrphanDirectives(root, noop);

  assert.equal(rowOf(root, "D-done").status, "done", "已完成不等于失败，监工不得自动返工");
});

test("悬空追加回收：超过追诉期的旧追加不再回收", () => {
  const root = sandbox();
  seed(root, {id: "D-old", lineage: "D-old"});
  const stale = {
    at: new Date(Date.now() - 48 * 3600_000).toISOString(),
    at_ts: Date.now() / 1000 - 48 * 3600,
    type: "direct",
    text: "两天前的话",
    shard: null,
    target: "D-old",
    stage: "S0",
    consumed: false,
  };
  appendFileSync(join(root, ".capitalist", "ledger", "direct.jsonl"), `${JSON.stringify(stale)}\n`, "utf8");

  __testing.rescueOrphanDirectives(root, noop);

  assert.equal(rowOf(root, "D-old").status, "done", "旧记录不重开：重开相当于重做原任务");
});
