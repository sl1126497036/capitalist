/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 申报答复的投递路径。
 *
 * 守的故障：工作进程上报后阻塞在 `capitalist report` 的等待循环里，不领取指令。这期间监工
 * 对申报的答复仍写进插话队列，没有投递点，结案后被判「无处投递」丢弃，会话里却留着一句
 * 「已转告工作进程：…」，看起来像监工自问自答。答复改挂派单，随裁决交回。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DirectivesModel} = require("../dist/model/dispatch/DirectivesModel.js");
const {VerdictService} = require("../dist/service/loop/VerdictService.js");

const SAY = "判据③按增量口径验收";

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-nudge-"));
  RootInitModel.of().createTaskRoot({target: "答复投递", policySpec: "minimal", root});
  return root;
}

function put(root, id, status) {
  DispatchWriteModel.of().appendDispatch(root, {
    id,
    at: new Date(Date.now() - 60_000).toISOString(),
    shard: id,
    action: `做 ${id}`,
    status,
    lineage: id,
    reported_at: new Date(Date.now() - 60_000).toISOString(),
  });
}

const rowOf = (root, id) => DispatchReadsModel.of().readDispatches(root).find((d) => d.id === id);
const directivesOf = (root) => DirectivesModel.of().listDirectives(root);

function apply(root, id, decision, say = SAY) {
  VerdictService.of().applyVerdict({
    root,
    state: {},
    msg: {
      id: `${id}-msg`,
      from: "W",
      dispatch: id,
      shard: id,
      lineage: id,
      kind: "question",
      needs: "decision",
      text: SAY
    },
    verdict: {decision, why: `判定为 ${decision}`, say, fallback: false},
    out: () => {
    },
  });
}

test("上报等裁决时：答复不出队，挂在派单上随裁决交回", () => {
  const root = sandbox();
  put(root, "N-1", "reported");
  apply(root, "N-1", "nudge");

  assert.equal(directivesOf(root).length, 0, "等待裁决期间写队列，结案后只会被丢弃");
  assert.equal(rowOf(root, "N-1").pending_reply, SAY, "答复挂在派单上");

  apply(root, "N-1", "accept");
  const d = rowOf(root, "N-1");
  assert.strictEqual(d.status, "done");
  assert.match(String(d.note ?? ""), /答复工作进程：判据③按增量口径验收/, "裁决理由带回答复，工作进程才读得到");
  assert.ok(!d.pending_reply, "答复用过即清，避免下一次裁决重复交付");
});

test("派单在执行中：答复照旧走插话队列", () => {
  const root = sandbox();
  put(root, "N-2", "claimed");
  apply(root, "N-2", "nudge");
  const rows = directivesOf(root);
  assert.equal(rows.length, 1, "执行中的进程下一轮会领取，写队列是正常路径");
  assert.equal(String(rows[0].text), SAY);
  assert.equal(String(rows[0].target), "N-2");
});

test("派单已终结：不写队列，记下无处投递的原因", () => {
  const root = sandbox();
  put(root, "N-3", "done");
  apply(root, "N-3", "nudge");
  assert.equal(directivesOf(root).length, 0, "终态派单没有进程可收，写队列只会留下一句假答复");
  const events = readFileSync(join(root, ".capitalist/ledger/events.jsonl"), "utf8");
  assert.match(events, /mq_nudge_undeliverable/, "投递失败要留证据");
});
