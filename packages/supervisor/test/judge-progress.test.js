/**
 * 调度层过程进度：工具入参摘要、stream-json 增量解析、活动增量折叠与 runtime 落盘 / 过期。
 * 全部为本地纯逻辑与临时目录读写，不启动模型通道。
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {ChatStreamService, summarizeToolInput} = require("../dist/service/channel/ChatStreamService.js");
const {ActivityService, applyJudgeDelta} = require("../dist/service/worker/ActivityService.js");
const {JudgeProgressModel} = require("../dist/model/record/JudgeProgressModel.js");

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cap-judge-"));
}

function item(over = {}) {
  return {
    key: "k",
    lane: "capitalist-brain-triage",
    phase: "start",
    label: "正在分析",
    started_at: "2026-12-21T00:00:00.000Z",
    updated_at: "2026-12-21T00:00:00.000Z",
    ...over,
  };
}

test("summarizeToolInput 按工具特征提取命令 / 检索 / 路径 / 链接并压成单行", () => {
  assert.equal(summarizeToolInput("Bash", {command: "git status\n"}), "git status");
  assert.equal(summarizeToolInput("Read", {file_path: "D:\\repo\\a.ts"}), "D:\\repo\\a.ts");
  // Grep 也带 path，不能被文件分支抢先：模式是核心，目录作后缀。
  assert.equal(summarizeToolInput("Grep", {pattern: "chainHas", path: "src"}), "chainHas @ src");
  assert.equal(summarizeToolInput("Glob", {pattern: "**/*.ts"}), "**/*.ts");
  assert.equal(summarizeToolInput("WebFetch", {url: "https://example.com"}), "https://example.com");
  assert.equal(summarizeToolInput("Bash", {}), "");
  // 未知工具回退到任意常见入参键。
  assert.equal(summarizeToolInput("Mystery", {query: "q"}), "q");
});

test("feedStreamChunk 拼接 input_json_delta 并在 content_block_stop 给出工具细节", () => {
  const st = ChatStreamService.of().createStreamState();
  const deltas = [];
  const lines = [
    {type: "content_block_start", index: 0, content_block: {type: "tool_use", name: "Bash", id: "t1"}},
    {type: "content_block_delta", index: 0, delta: {type: "input_json_delta", partial_json: '{"command":"git '}},
    {type: "content_block_delta", index: 0, delta: {type: "input_json_delta", partial_json: 'status --short"}'}},
    {type: "content_block_stop", index: 0},
  ].map((e) => JSON.stringify({type: "stream_event", event: e})).join("\n") + "\n";
  ChatStreamService.of().feedStreamChunk(lines, (d) => deltas.push(d), st);
  const starts = deltas.filter((d) => d.kind === "tool" && !d.detail);
  const stops = deltas.filter((d) => d.kind === "tool" && d.detail);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].name, "Bash");
  assert.equal(stops.length, 1);
  assert.equal(stops[0].name, "Bash");
  assert.equal(stops[0].detail, "git status --short");
});

test("applyJudgeDelta 折叠工具 / 思考 / 正文增量且不修改原对象", () => {
  const start = item();
  const toolStart = applyJudgeDelta(start, {kind: "tool", name: "Bash"});
  assert.equal(toolStart.phase, "tool");
  assert.equal(toolStart.label, "正在执行核查命令");
  // 新工具开始时清空上一工具细节，避免张冠李戴。
  assert.equal(toolStart.detail, "");
  assert.equal(start.label, "正在分析");

  const toolDetail = applyJudgeDelta(toolStart, {kind: "tool", name: "Bash", detail: "git log -1"});
  assert.equal(toolDetail.detail, "git log -1");

  const thinking = applyJudgeDelta(item({detail: "旧片段"}), {kind: "thinking", text: "需要核对上一轮结论"});
  assert.equal(thinking.label, "正在思考");
  assert.ok(thinking.detail.includes("需要核对上一轮结论"));

  // 模型开始输出 DO 协议正文时撤下工具细节，只保留“形成结论”状态。
  const text = applyJudgeDelta(toolDetail, {kind: "text", text: "DO accept"});
  assert.equal(text.label, "正在形成判定结论");
  assert.equal(text.detail, "");
});

test("applyJudgeDelta 跨阶段不串味：工具命令不进入后续思考，同阶段思考分片才拼接", () => {
  const tool = applyJudgeDelta(item(), {kind: "tool", name: "Bash", detail: "git status --short"});
  assert.equal(tool.phase, "tool");

  // 工具调用后的第一段思考重新起头，不能把上一工具的命令拼到摘要前。
  const afterTool = applyJudgeDelta(tool, {kind: "thinking", text: "工作区有未提交改动"});
  assert.equal(afterTool.phase, "thinking");
  assert.equal(afterTool.detail, "工作区有未提交改动");
  assert.ok(!afterTool.detail.includes("git status"));

  // 同一思考阶段的连续分片接续旧摘要，保留尾部上下文。
  const continued = applyJudgeDelta(afterTool, {kind: "thinking", text: "，需要复核"});
  assert.ok(continued.detail.startsWith("工作区有未提交改动"));
  assert.ok(continued.detail.includes("需要复核"));

  // 正文结论阶段清空细节后再进入思考，也不回串旧内容。
  const verdict = applyJudgeDelta(afterTool, {kind: "text", text: "DO accept"});
  const rethink = applyJudgeDelta(verdict, {kind: "thinking", text: "再确认一次"});
  assert.equal(rethink.detail, "再确认一次");
});

test("feedStreamChunk 隔离单行回调异常：onDelta 抛错不阻断后续事件解析", () => {
  const st = ChatStreamService.of().createStreamState();
  const seen = [];
  let calls = 0;
  const onDelta = (d) => {
    calls += 1;
    // 第一条工具事件的回调故意失败，模拟看板 / 进度旁路异常。
    if (calls === 1) throw new Error("boom");
    seen.push(d);
  };
  const lines = [
    {type: "content_block_start", index: 0, content_block: {type: "tool_use", name: "Bash", id: "t1"}},
    {type: "content_block_start", index: 1, content_block: {type: "tool_use", name: "Read", id: "t2"}},
  ].map((e) => JSON.stringify({type: "stream_event", event: e})).join("\n") + "\n";
  assert.doesNotThrow(() => ChatStreamService.of().feedStreamChunk(lines, onDelta, st));
  // 第一行回调失败被隔离，第二行仍正常解析并回调。
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, "Read");
});

test("JudgeProgressModel 落盘可读回，残条按 TTL 过期，损坏文件不抛", () => {
  const root = tmpRoot();
  try {
    const model = JudgeProgressModel.of();
    assert.deepEqual(model.read(root), []);
    model.write(root, [
      item({key: "fresh", updated_at: new Date().toISOString()}),
      item({key: "stale", updated_at: new Date(Date.now() - 6 * 60_000).toISOString()}),
    ]);
    assert.deepEqual(model.read(root).map((x) => x.key), ["fresh"]);
    // 损坏文件按“无进度”处理，不向看板抛错。
    fs.writeFileSync(model.file(root), "{not-json", "utf8");
    assert.deepEqual(model.read(root), []);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test("ActivityService 判定生命周期落盘并可按派单 / 全局查询，结束即清空", () => {
  const root = tmpRoot();
  try {
    const act = ActivityService.of();
    act.beginJudge(root, {key: "k1", dispatch: "D-9", lane: "capitalist-brain-triage"});
    const mine = act.judgeForDispatch(root, "D-9");
    assert.ok(mine);
    assert.equal(mine.label, "正在分析");
    assert.equal(mine.dispatch, "D-9");
    assert.equal(act.judgeForDispatch(root, "D-other"), null);
    assert.equal(act.currentJudge(root)?.key, "k1");
    act.endJudge(root, "k1");
    assert.deepEqual(act.judgeProgressOf(root), []);
    assert.equal(act.currentJudge(root), null);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
