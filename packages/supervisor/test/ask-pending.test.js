/**
 * 待生成的提问：代码自己发现卡住的地方只登记事由，问句与选项由调度层补出。
 *
 * 判据：`ask_pending` 事件为队列，补出问题后写 `ask_composed`；同一事由只生成一条；
 * 判定通道不可用时按事由摘要登记自由作答，不让卡住的事在界面上消失。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {TriageService} = require("../dist/service/judge/TriageService.js");
const {InboxModel} = require("../dist/model/dispatch/InboxModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

const DIRS = ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"];

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-ask-pending-"));
  for (const d of DIRS) mkdirSync(join(root, ".capitalist", d), {recursive: true});
  return root;
}

function seedPending(root, key = "cascade:D-1:0") {
  TriageService.of().recordAskPending(root, {
    key,
    cause: "cascade",
    summary: "级联失败 D-1：依赖不可用",
    facts: ["失败的节点：D-1（补完这一节）", "连续失败 3 次后级联判定失败"],
    dispatch: "D-1",
    shard: "",
  });
}

function stubCompose(impl) {
  const svc = TriageService.of();
  const prev = svc.composeAsk;
  svc.composeAsk = impl;
  return () => {
    svc.composeAsk = prev;
  };
}

// 补生成在后台进行，等它跑完再断言。
async function settle() {
  await new Promise((r) => setTimeout(r, 10));
}

test("补生成提问：问句与选项来自调度层，事件记录已生成", async () => {
  const root = sandbox();
  seedPending(root);
  const restore = stubCompose(async () => ({
    question: "这条子树要重跑还是放弃？",
    options: ["重跑整个子树", "放弃这条子树"],
    why: "依赖不可用",
    fallback: false,
  }));
  try {
    await TriageService.of().composePendingAsks(root, () => {});
    await settle();

    const asks = InboxModel.of().openInboxAsks(root);
    assert.strictEqual(asks.length, 1, "生成一条问题");
    assert.strictEqual(asks[0].text, "这条子树要重跑还是放弃？");
    assert.deepStrictEqual(asks[0].options, ["重跑整个子树", "放弃这条子树"]);
    assert.strictEqual(asks[0].dispatch, "D-1");
    assert.strictEqual(asks[0].to, undefined, "默认交由用户处理，面板可见");

    const composed = JsonFileUtils.of()
      .readJsonl(LedgerModel.of().eventsPath(root))
      .filter((e) => String(e.event) === "ask_composed");
    assert.strictEqual(composed.length, 1);
    assert.strictEqual(composed[0].ask_key, "cascade:D-1:0");

    await TriageService.of().composePendingAsks(root, () => {});
    await settle();
    assert.strictEqual(InboxModel.of().openInboxAsks(root).length, 1, "同一事由不再生成第二条");
  } finally {
    restore();
  }
});

test("判定通道不可用：按事由摘要登记自由作答", async () => {
  const root = sandbox();
  seedPending(root, "retry:D-2");
  const restore = stubCompose(async () => ({question: "", options: [], why: "", fallback: true, error: "通道不可用"}));
  try {
    await TriageService.of().composePendingAsks(root, () => {});
    await settle();

    const asks = InboxModel.of().openInboxAsks(root);
    assert.strictEqual(asks.length, 1, "兜底也要让用户看到卡住的事");
    assert.match(String(asks[0].text), /依赖不可用/, "以事由摘要为问题");
    assert.strictEqual(asks[0].kind, "question", "无选项时为自由作答");
    assert.strictEqual(asks[0].options, undefined);
  } finally {
    restore();
  }
});

test("同一事由重复登记：只留一条待生成，避免每轮写入同一条", () => {
  const root = sandbox();
  seedPending(root);
  seedPending(root);
  const pending = JsonFileUtils.of()
    .readJsonl(LedgerModel.of().eventsPath(root))
    .filter((e) => String(e.event) === "ask_pending");
  assert.strictEqual(pending.length, 1, "同一 key 只登记一次");
});
