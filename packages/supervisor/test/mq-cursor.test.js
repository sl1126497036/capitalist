/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 申报游标要等判定出结论才推进。
 *
 * 旧实现先提交整段游标，再将判定任务投入异步池：判定完成前进程重启，该结论将永久丢失，
 * 派单停留在 `reported` 空等，十分钟后被退回重派，同一件事再做一遍。
 * 现在按段推进：段内每条都出了结论才越过这段；中途崩溃只会重读，不会漏判。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, writeFileSync, mkdirSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {MqService} = require("../dist/service/loop/MqService.js");
const {MqModel} = require("../dist/model/dispatch/MqModel.js");

function sandbox(lines) {
  const root = mkdtempSync(join(tmpdir(), "capitalist-mq-cursor-"));
  mkdirSync(join(root, ".capitalist", "mq"), {recursive: true});
  writeFileSync(join(root, ".capitalist", "mq", "reports.jsonl"), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  return root;
}

// 落盘游标：无法读取即按 0 处理，表示尚未越过任何一行。
function cursorOf(root) {
  try {
    return Number(JSON.parse(readFileSync(join(root, ".capitalist", "mq", "cursor.json"), "utf8")).offset ?? 0);
  } catch {
    return 0;
  }
}

const rows = [
  {id: "m-1", from: "W1", kind: "done", dispatch: "D-1", shard: "D-1", text: "做完了 1"},
  {id: "m-2", from: "W2", kind: "done", dispatch: "D-2", shard: "D-2", text: "做完了 2"},
];

test("判定结论未落定前，落盘游标停在原处", () => {
  const root = sandbox(rows);
  const first = MqModel.of().readPendingMq(root);
  assert.strictEqual(first.messages.length, 2);

  const seg = MqService.of().openCursorSegment(root, first.nextOffset, 2);
  MqService.of().settleCursorSegment(seg);
  assert.strictEqual(cursorOf(root), 0, "段中仍有一条未出结论，游标不得越过");
  MqService.of().settleCursorSegment(seg);
  assert.strictEqual(cursorOf(root), first.nextOffset, "最后一条结论落地即提交");
});

test("后段先完成也不越过前段：游标按段首顺序推进", () => {
  const root = sandbox(rows);
  const read = MqModel.of().readPendingMq(root);
  const a = MqService.of().openCursorSegment(root, 10, 1);
  const b = MqService.of().openCursorSegment(root, read.nextOffset, 1);

  MqService.of().settleCursorSegment(b);
  assert.strictEqual(cursorOf(root), 0, "前段仍在判定，游标不得跳至后段");

  MqService.of().settleCursorSegment(a);
  assert.strictEqual(cursorOf(root), b.offset, "前段落地后，两段一起越过");
});

test("读取位置可临时抬高：同一批不必每轮重读", () => {
  const root = sandbox(rows);
  const all = MqModel.of().readPendingMq(root);
  const rest = MqModel.of().readPendingMq(root, all.nextOffset);
  assert.strictEqual(rest.messages.length, 0, "从抬高后的位置无法读到已读过的申报");
  assert.strictEqual(cursorOf(root), 0, "抬高读取位置不动落盘游标");
});
