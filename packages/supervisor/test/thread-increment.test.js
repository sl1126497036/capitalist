/** 会话增量裁剪与单会话取数：共用规则下的尾部片段、工具结果、改写行与截断信号。 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync, rmSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {MessageIncrementRules} = require("../dist/service/board/message/MessageIncrementRules.js");
const {ThreadFlowService} = require("../dist/service/board/thread/ThreadFlowService.js");

function at(sec) {
  return `2026-01-01T00:00:${String(sec).padStart(2, "0")}.000Z`;
}

function ts(sec) {
  return Date.parse(at(sec)) / 1000;
}

function viewMsg(id, sec, extra = {}) {
  return {id, at: at(sec), role: "worker", kind: "output", text: id, view: true, tool: "", cmd: "", status: "", thread: "s1", ...extra};
}

test("增量裁剪：运行中尾部只重发最新时刻的 worker 视图块，不重发对话气泡", () => {
  const rules = MessageIncrementRules.of();
  const messages = [
    viewMsg("w-old", 1),
    {id: "s-talk", at: at(3), role: "supervisor", kind: "say", text: "对话", tool: "", cmd: "", status: "", thread: "s1"},
    viewMsg("w-tail", 4),
  ];
  assert.deepStrictEqual(rules.visibleOf(messages, {since: 0}).map((m) => m.id), ["w-old", "s-talk", "w-tail"]);
  // 最新时刻是对话气泡：游标已停在 3，旧 worker 视图块也不是可增长尾部，不得重新下发。
  const onlyTalkNewest = [viewMsg("w-old", 1), messages[1]];
  assert.deepStrictEqual(rules.visibleOf(onlyTalkNewest, {since: ts(3), live: true}).map((m) => m.id), []);
  // 最新时刻是 worker 视图块：游标停在其时刻时要重新下发，让增长的正文刷新。
  assert.deepStrictEqual(rules.visibleOf(messages, {since: ts(4), live: true}).map((m) => m.id), ["w-tail"]);
  assert.deepStrictEqual(rules.visibleOf(messages, {since: ts(4), live: false}).map((m) => m.id), []);
});

test("增量裁剪：工具结果晚到与内容被改写的行按实际刷新时刻补发", () => {
  const rules = MessageIncrementRules.of();
  const messages = [
    viewMsg("tool-1", 1, {kind: "tool", result: "结果", result_at: at(5)}),
    viewMsg("body-1", 2, {kind: "thinking", view: true}),
  ];
  const touched = new Map([["body-1", ts(4)]]);
  assert.deepStrictEqual(rules.visibleOf(messages, {since: ts(3), touched}).map((m) => m.id), ["tool-1", "body-1"]);
  assert.strictEqual(rules.cursorOf(messages, ts(3), touched), ts(5), "游标按结果与改写时刻推进");
  assert.strictEqual(rules.cursorOf([], ts(7)), ts(7), "没有新消息时游标停在原处");
});

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-thread-increment-"));
  for (const d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) {
    mkdirSync(join(root, ".capitalist", d), {recursive: true});
  }
  return root;
}

test("单会话取数：窗口已裁掉游标之后的消息时必须标 truncated，不静默丢失", () => {
  const root = scratch();
  try {
    const rows = [1, 2, 3, 4].map((n) => ({
      id: `1-${n}`,
      at: at(n),
      status: "open",
      action: `把任务 ${n} 做完`,
      title: `任务 ${n}`,
      shard: "s1",
      lineage: "1",
    }));
    writeFileSync(join(root, ".capitalist", "inbox", "dispatch.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const full = ThreadFlowService.of().buildThreadDetail(root, "s1", "", {limit: 2, since: 0});
    assert.equal(full.truncated, true, "全量窗口不足时标记截断");

    // 游标停在 T2 之后、窗口最早一条 T3 之前：T2 与 T3 之间的新增会被窗口裁掉，必须标记截断。
    const clipped = ThreadFlowService.of().buildThreadDetail(root, "s1", "", {limit: 2, since: ts(2) + 0.5});
    assert.deepStrictEqual(clipped.messages.map((m) => m.id).sort(), ["1-3", "1-4"].sort());
    assert.equal(clipped.truncated, true, "窗口裁掉游标之后的消息时必须标记截断");

    // 游标恰好等于窗口最早一条：窗口覆盖从游标起的全部分新增，不误报截断。
    const covered = ThreadFlowService.of().buildThreadDetail(root, "s1", "", {limit: 2, since: ts(3)});
    assert.equal(covered.truncated, false, "窗口仍覆盖游标之后的内容时不标记截断");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
