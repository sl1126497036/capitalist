/**
 * 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。
 *
 * 流式日志投影按事件片段出消息：正文一段一条、思考一段一条、工具调用一条，时间取事件时间；
 * 工具结果挂在调用行上，不再单独成消息，也不再有末尾的 `▸` 汇总块。纯文本日志仍按行切块。
 */

const test = require("node:test");
const assert = require("node:assert");
const {appendFileSync, mkdtempSync, mkdirSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {MessageStreamService} = require("../dist/service/board/message/MessageStreamService.js");

const SHARD = "steps";
const TID = "shard:steps";
const DISPATCH = "D-steps";
const WORKER = "W-steps";

// 派单早于所有事件，事件按真实先后排列；固定在未来会让增量游标越过结果时刻。
const T1 = new Date(Date.now() - 30_000).toISOString();
const T2 = new Date(Date.now() - 20_000).toISOString();
const T3 = new Date(Date.now() - 10_000).toISOString();

const line = (ev) => JSON.stringify(ev);

const assistant = (uuid, content, at) =>
  line({type: "assistant", uuid, message: {content}, __timestamp: at});

function scenario(rows) {
  const root = mkdtempSync(join(tmpdir(), "capitalist-steps-"));
  RootInitModel.of().createTaskRoot({target: "步骤投影", policySpec: "minimal", root});
  for (const d of [
    "runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions",
    "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root",
  ]) {
    mkdirSync(join(root, ".capitalist", d), {recursive: true});
  }

  const startedAt = new Date(Date.now() - 60_000).toISOString();
  DispatchWriteModel.of().appendDispatch(root, {
    id: DISPATCH,
    at: startedAt,
    stage: "S0",
    shard: SHARD,
    action: "改一处文案",
    status: "running",
    lineage: DISPATCH,
  });

  const log = WorkersModel.of().workerLogPath(root, WORKER);
  mkdirSync(join(root, ".capitalist", "workers", WORKER), {recursive: true});
  writeFileSync(log, rows.join("\n") + "\n");

  const t1 = Date.now() / 1000;
  WorkersModel.of().registerWorker(root, {
    id: WORKER,
    host: "generic",
    pid: process.pid,
    session: "sess-steps",
    dispatch: DISPATCH,
    shard: SHARD,
    stage: "S0",
    started_at: new Date((t1 - 60) * 1000).toISOString(),
    heartbeat_at: new Date(t1 * 1000).toISOString(),
    heartbeat_ts: t1,
    status: "running",
    log,
  });
  return {root, log};
}

function streamRows() {
  const long = Array.from({length: 20}, (_, i) => `第 ${i + 1} 行`).join("\n");
  return [
    assistant("u-1", [
      {type: "thinking", thinking: "想一下"},
      {type: "text", text: "先看文件"},
      {type: "tool_use", id: "toolu-1", name: "Read", input: {file_path: "a.ts"}},
    ], T1),
    line({
      type: "user",
      uuid: "u-2",
      message: {content: [{type: "tool_result", tool_use_id: "toolu-1", content: [{type: "text", text: "文件内容"}]}]},
      __timestamp: T2,
    }),
    assistant("u-3", [{type: "text", text: long}], T3),
  ];
}

test("流式日志：正文/思考/工具按事件时间排序，长正文不再按行切块", () => {
  const {root} = scenario(streamRows());
  const {messages} = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  const worker = messages.filter((m) => m.role === "worker");
  assert.deepStrictEqual(worker.map((m) => m.kind), ["thinking", "output", "tool", "output"]);
  assert.deepStrictEqual(worker.map((m) => m.at), [T1, T1, T1, T3]);

  const [think, first, tool, second] = worker;
  assert.strictEqual(think.text, "想一下");
  assert.strictEqual(first.text, "先看文件");
  assert.strictEqual(second.text.split("\n").filter(Boolean).length, 20, "一段正文一条消息");
  assert.strictEqual(tool.text, "读取 a.ts");
  assert.strictEqual(tool.tool, "Read");
  assert.strictEqual(tool.status, "ok");
  assert.strictEqual(tool.result, "文件内容");
  assert.strictEqual(tool.result_lines, 1);
  assert.ok(messages.every((m) => !String(m.text).startsWith("▸")), "不再生成末尾工具汇总块");
});

test("流式日志：工具被拒绝或尚无结果时不标状态", () => {
  const rows = [
    assistant("u-9", [{type: "tool_use", id: "toolu-9", name: "Bash", input: {command: "rm -rf /tmp/x"}}], T1),
  ];
  const {root} = scenario(rows);
  const {messages} = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  const tool = messages.find((m) => m.kind === "tool");
  assert.ok(tool);
  assert.strictEqual(tool.status, "");
  assert.strictEqual(tool.result, undefined);
  assert.strictEqual(tool.cmd, "rm -rf /tmp/x");
});

test("流式日志：回报与申报同一份内容时只保留申报卡", () => {
  const note = "核对任务根现状后按清单执行，共改 63 条文案，未运行测试与构建，产出物已逐条写入报告文件。";
  const {root} = scenario([assistant("u-1", [{type: "text", text: "做完了"}], T1)]);
  appendFileSync(
    join(root, ".capitalist", "ledger", "events.jsonl"),
    [
      line({at: "2026-12-09T10:00:06.000Z", event: "dispatch_reported", dispatch: DISPATCH, worker: WORKER, note}),
      line({
        at: "2026-12-09T10:00:08.000Z",
        event: "mq_message",
        dispatch: DISPATCH,
        from: WORKER,
        text: `${note}\n\n证据：git diff 显示改动范围`
      }),
    ].join("\n") + "\n",
  );
  const {messages} = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  const reports = messages.filter((m) => m.event === "dispatch_reported");
  const mqs = messages.filter((m) => m.event === "mq_message");
  assert.strictEqual(reports.length, 0, "同一份回报只留一张卡");
  assert.strictEqual(mqs.length, 1);
});

test("流式日志：收尾回放与正文分两片到达时不再多出一条同文消息", () => {
  const text = "派单 #152-1 已完成，监工裁决通过。\n\n执行摘要：三处文案已改。";
  const {root, log} = scenario([assistant("u-1", [{type: "text", text}], T3)]);
  const first = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  assert.strictEqual(first.messages.filter((m) => m.text === text).length, 1, "正文一条");

  // 回合收尾的 result 事件随后追加，正文与回放分属两次读取。
  appendFileSync(log, line({type: "result", subtype: "success", result: text, __timestamp: T3}) + "\n");
  const second = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  assert.strictEqual(second.messages.filter((m) => m.text === text).length, 1, "回放不另成一条");
});

test("纯文本日志：仍按行切块，不产生步骤", () => {
  const body = Array.from({length: 20}, (_, i) => `普通日志第 ${i + 1} 行`).join("\n");
  const {root} = scenario([body]);
  const {messages} = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  const outputs = messages.filter((m) => m.kind === "output");
  assert.ok(outputs.length >= 2, "纯文本日志维持按行切块");
  assert.ok(messages.every((m) => m.kind !== "tool"));
});

test("流式日志：结果后到时按 since 补发工具行，编号不变", () => {
  const rows = [
    assistant("u-1", [{type: "tool_use", id: "toolu-2", name: "Read", input: {file_path: "b.ts"}}], T1),
  ];
  const {root, log} = scenario(rows);
  const first = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  const before = first.messages.find((m) => m.kind === "tool");
  assert.ok(before);
  assert.strictEqual(before.result, undefined);

  appendFileSync(
    log,
    line({
      type: "user",
      uuid: "u-2",
      message: {
        content: [{
          type: "tool_result",
          tool_use_id: "toolu-2",
          content: [{type: "text", text: "后到的内容"}]
        }]
      },
      __timestamp: T2,
    }) + "\n",
  );
  const second = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400, since: first.next_since});
  const after = second.messages.find((m) => m.kind === "tool");
  assert.ok(after, "结果到达后补发工具行");
  assert.strictEqual(after.id, before.id, "补发不换号");
  assert.strictEqual(after.result, "后到的内容");
  assert.strictEqual(after.status, "ok");
});


test("运行中增量补发尾部片段：正文增长能在原消息上更新", () => {
  const {root} = scenario(streamRows());
  const lastAt = Date.parse(T3);
  const {messages, next_since} = MessageStreamService.of().messages(root, TID, SHARD, {
    since: lastAt,
    limit: 400,
  });
  const worker = messages.filter((m) => m.role === "worker");

  // 尾部片段与游标时刻相同：按 `> since` 会遗漏该片段，正文将停在上一轮未完的半句话处。
  assert.deepStrictEqual(worker.map((m) => m.kind), ["output"]);
  assert.equal(Date.parse(worker[0].at), lastAt);
  assert.equal(next_since, lastAt, "补发不推进游标");
});

test("流式日志：读取派单说明只报语义角色，正文不进界面，普通文件照常展示", () => {
  const {root, log} = scenario([]);
  const brief = join(root, ".capitalist", "workers", WORKER, "brief.md");
  const resultOf = (uuid, toolId, text) =>
    line({
      type: "user",
      uuid,
      message: {content: [{type: "tool_result", tool_use_id: toolId, content: [{type: "text", text}]}]},
      __timestamp: T2,
    });
  writeFileSync(
    log,
    [
      assistant(
        "u-1",
        [
          {type: "text", text: "先复查要求"},
          {type: "tool_use", id: "toolu-b", name: "Read", input: {file_path: brief}},
          {type: "tool_use", id: "toolu-a", name: "Read", input: {file_path: "src/a.ts"}},
        ],
        T1,
      ),
      resultOf("u-2", "toolu-b", "你是独立的工作进程，不是监工。任务根……"),
      resultOf("u-3", "toolu-a", "export const a = 1;"),
    ].join("\n") + "\n",
  );

  const {messages} = MessageStreamService.of().messages(root, TID, SHARD, {limit: 400});
  const [internal, normal] = messages.filter((m) => m.kind === "tool");
  assert.strictEqual(internal.text, "读取派单说明", "编排物料只报语义角色，不报文件路径");
  assert.strictEqual(internal.result, undefined, "派单说明的正文不下发到界面");
  assert.strictEqual(normal.text, "读取 src/a.ts", "普通文件仍报路径");
  assert.strictEqual(normal.result, "export const a = 1;", "普通文件的读取结果照常展示");
});
