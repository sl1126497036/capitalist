const test = require("node:test");
const assert = require("node:assert");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {WorkerLogService} = require("../dist/service/worker/WorkerLogService.js");
const {ActivityService} = require("../dist/service/worker/ActivityService.js");
const line = (ev) => JSON.stringify(ev);
const assistant = (content) => line({type: "assistant", message: {role: "assistant", content}});
const toolResult = () => line({
  type: "user",
  message: {role: "user", content: [{type: "tool_result", tool_use_id: "t1", content: "ok"}]}
});

test("模型正在写正文 -> reply", () => {
  const parts = WorkerLogService.of().parseWorkerLog([assistant([{
    type: "text",
    text: "这一单已经改完。"
  }])], {stream: true});
  assert.deepStrictEqual(parts.lastAction, {phase: "reply", tool: "", command: ""});
  assert.strictEqual(ActivityService.of().doingOfAction(parts.lastAction), "reply");
});

test("命令类工具正运行中 -> command，并按命令区分测试 / 构建", () => {
  const run = (cmd) =>
    WorkerLogService.of().parseWorkerLog(
      [assistant([{type: "tool_use", id: "t1", name: "Bash", input: {command: cmd}}])],
      {stream: true},
    ).lastAction;

  const testing = run("cd /repo && npm test");
  assert.strictEqual(testing.phase, "command");
  assert.strictEqual(ActivityService.of().doingOfAction(testing), "test");

  const building = run("npm run build");
  assert.strictEqual(ActivityService.of().doingOfAction(building), "build");

  const plain = run("git status --short");
  assert.strictEqual(ActivityService.of().doingOfAction(plain), "command");
});

test("联网 / 子代理类工具 -> waiting", () => {
  const parts = WorkerLogService.of().parseWorkerLog(
    [assistant([{type: "tool_use", id: "t1", name: "WebFetch", input: {url: "https://example.com"}}])],
    {stream: true},
  );
  assert.strictEqual(parts.lastAction.phase, "waiting");
  assert.strictEqual(ActivityService.of().doingOfAction(parts.lastAction), "waiting");
});

test("本地读写工具不强行填入动作：无法判定时返回空，由界面回退", () => {
  const parts = WorkerLogService.of().parseWorkerLog(
    [assistant([{type: "tool_use", id: "t1", name: "Read", input: {file_path: "a.ts"}}])],
    {stream: true},
  );
  assert.strictEqual(parts.lastAction, null);
  assert.strictEqual(ActivityService.of().doingOfAction(parts.lastAction), "");
});

test("工具结果已回 / 本回合已 result -> 明确没有运行中的动作（null），不沿用旧命令", () => {
  const afterTool = WorkerLogService.of().parseWorkerLog(
    [assistant([{type: "tool_use", id: "t1", name: "Bash", input: {command: "npm test"}}]), toolResult()],
    {stream: true},
  );
  assert.strictEqual(afterTool.lastAction, null);
  assert.strictEqual(ActivityService.of().doingOfAction(afterTool.lastAction), "");

  const afterResult = WorkerLogService.of().parseWorkerLog(
    [assistant([{type: "text", text: "做完了"}]), line({type: "result", result: "done"})],
    {stream: true},
  );
  assert.strictEqual(afterResult.lastAction, null);
});

test("只有思考的事件不算在生成回复", () => {
  const parts = WorkerLogService.of().parseWorkerLog(
    [assistant([{type: "thinking", thinking: "先看一遍文件"}])],
    {stream: true},
  );
  assert.strictEqual(parts.lastAction, null);
  assert.strictEqual(ActivityService.of().doingOfAction(parts.lastAction), "");
});

test("测试 / 构建命令的识别只认明确入口，不把普通脚本猜成构建", () => {
  assert.strictEqual(ActivityService.of().isTestCommand("vitest run"), true);
  assert.strictEqual(ActivityService.of().isTestCommand("go test ./..."), true);
  assert.strictEqual(ActivityService.of().isTestCommand("npm run lint"), false);
  assert.strictEqual(ActivityService.of().isBuildCommand("tsc -p tsconfig.json"), true);
  assert.strictEqual(ActivityService.of().isBuildCommand("npm run build"), true);
  assert.strictEqual(ActivityService.of().isBuildCommand("npm run dev"), false);
});

test("监工活动：按正在执行的动作出词，指令与待答申报依次兜底，最后才是空闲", () => {
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({action: "triage"}), {
    kind: "analyze",
    action: "triage"
  });
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({action: "chat", hasPendingReceipt: true}), {
    kind: "reply",
    action: "chat",
  }, "对话在跑时按回复出词，不被待答申报顶掉");
  assert.deepStrictEqual(
    ActivityService.of().supervisorActivityOf({action: "", pendingDirectives: ["dispatch"], hasPendingReceipt: true}),
    {kind: "dispatch", action: "dispatch"},
    "指令阶段先于分诊：队列里还有指令时按派单出词",
  );
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({action: "", pendingDirectives: ["pause"]}), {
    kind: "scheduling",
    action: "",
  }, "只有暂停、唤醒这类调度动作时按调度出词");
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({action: "", hasPendingReceipt: true}), {
    kind: "analyze",
    action: "triage",
  });
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({action: ""}), {
    kind: "idle",
    action: ""
  }, "没有动作就是空闲，不臆造动作");
});

test("监工活动：队列清空后写总结单独成档，不被答复顶掉", () => {
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({action: "summary"}), {
    kind: "summary",
    action: "summary",
  });
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({
    action: "summary",
    hasPendingReceipt: true,
    running: 0
  }), {
    kind: "summary",
    action: "summary",
  });
});

test("监工活动：收尾复核单独成档，与写总结并存时按写总结报", () => {
  assert.deepStrictEqual(ActivityService.of().supervisorActivityOf({action: "review"}), {
    kind: "review",
    action: "review",
  });
  const leaveReview = ActivityService.of().enterSupervisorAction("review");
  assert.strictEqual(ActivityService.of().currentSupervisorAction(), "review");
  const leaveSummary = ActivityService.of().enterSupervisorAction("summary");
  assert.strictEqual(ActivityService.of().currentSupervisorAction(), "summary", "两类同时存在时按写总结报");
  leaveSummary();
  assert.strictEqual(ActivityService.of().currentSupervisorAction(), "review", "总结结束后回到复核");
  leaveReview();
  assert.strictEqual(ActivityService.of().currentSupervisorAction(), "");
});

test("正在执行的动作可重入，计数归零才退出", () => {
  const leaveA = ActivityService.of().enterSupervisorAction("chat");
  const leaveB = ActivityService.of().enterSupervisorAction("chat");
  assert.strictEqual(ActivityService.of().currentSupervisorAction(), "chat");
  leaveA();
  assert.strictEqual(ActivityService.of().currentSupervisorAction(), "chat", "还有一个同名动作运行中，不能提前退出");
  leaveB();
  assert.strictEqual(ActivityService.of().currentSupervisorAction(), "");
  leaveB();
  assert.strictEqual(ActivityService.of().currentSupervisorAction(), "", "重复收尾不破坏状态");
});
