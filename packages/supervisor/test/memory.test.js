const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {LIMITS} = require("../dist/model/record/MemoryModel.js");
const {MemoryModel} = require("../dist/model/record/MemoryModel.js");
const {MemoryService} = require("../dist/service/context/MemoryService.js");
const MEMORY_MAX = LIMITS.memoryMax;
const MEMORY_NOTE_MAX = LIMITS.memoryNoteMax;
const MEMORY_TTL_DAYS = LIMITS.memoryTtlDays;
const DAY = LIMITS.dayMs;
const {ClearByBucketService} = require("../dist/service/board/thread/ClearByBucketService.js");
const {TurnDispatchService} = require("../dist/service/board/chat/TurnDispatchService.js");
const {ChatSettleService} = require("../dist/service/board/chat/ChatSettleService.js");
const {ParseReplyService} = require("../dist/service/channel/ParseReplyService.js");

function sandbox(name = "capitalist-mem-") {
  const root = mkdtempSync(join(tmpdir(), name));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  return root;
}

test("只收两类：习惯与环境、项目踩坑，第三类被拒", () => {
  assert.equal(MemoryModel.of().isMemoryKind("habit"), true);
  assert.equal(MemoryModel.of().isMemoryKind("blocker"), true);
  assert.equal(MemoryModel.of().isMemoryKind("other"), false);

  const root = sandbox();
  const made = MemoryModel.of().addMemory(root, "用户要求回复里先给结论再展开", "preference");
  assert.ok(made);
  assert.equal(made.kind, "blocker", "非法类别按卡点收，不允许产生第三类");
  assert.equal(MemoryModel.of().loadMemories(root).length, 1);
});

test("收录范围不只有卡点：默认按习惯/环境收，无关键词也不拒，可改可删", () => {
  const root = sandbox();
  /* 面板新增不传类别：运行环境这类内容不能默认写成卡点。 */
  const env = MemoryModel.of().addMemory(root, "运行环境：Windows 11 + Node 22，包管理用 pnpm，工作目录在 D 盘");
  assert.ok(env, "运行环境内容必须能保存");
  assert.equal(env.kind, "habit", "默认按习惯/环境收，不是卡点");
  assert.equal(env.keys.length > 0, true, "有实词时仍要能提炼关键词");

  /* 纯符号或纯数字等无法提取关键词的内容：非空即收录，不因“非卡点”而拒绝。 */
  const bare = MemoryModel.of().addMemory(root, "！！");
  assert.ok(bare, "提不出关键词也应保存");
  assert.equal(bare.kind, "habit");
  assert.deepEqual(bare.keys, [], "无法提取关键词时 keys 为空，仅不参与自动注入");

  const listed = MemoryModel.of().memorySnapshot(root);
  assert.equal(listed.stats.count, 2, "写入后能在快照（面板列表）里正常列出");
  assert.equal(listed.stats.habit, 2);

  /* 编辑：正文与类别都能改，改完仍是同一条。 */
  const edited = MemoryModel.of().updateMemory(root, bare.id, {note: "项目约定：不要动 .capitalist 下的文件"});
  assert.ok(edited);
  assert.equal(edited.id, bare.id);
  assert.equal(edited.note, "项目约定：不要动 .capitalist 下的文件");
  assert.ok(edited.keys.length > 0, "改成有实词的内容后要重算关键词");

  /* 删除：条目可被移除。 */
  assert.equal(MemoryModel.of().deleteMemory(root, env.id), true);
  assert.equal(MemoryModel.of().deleteMemory(root, bare.id), true);
  assert.equal(MemoryModel.of().loadMemories(root).length, 0);
});

test("同类卡点合并更新，不同类不合并", () => {
  const root = sandbox();
  const a = MemoryModel.of().rememberLesson(root, "派单附件误带：用户没贴图，模型从历史里挑了旧图", "D-1");
  const b = MemoryModel.of().rememberLesson(root, "派单附件误带：从会话历史挑了旧图，用户没贴图", "D-2");
  assert.equal(b.id, a.id, "同一类卡点应合并到同一条");
  assert.equal(b.count, 2);
  assert.equal(b.last_dispatch, "D-2");

  const habit = MemoryModel.of().rememberLesson(root, "用户习惯：回复先给结论", "D-3", "habit");
  assert.notEqual(habit.id, a.id, "不同类别的条目不能合并");
  assert.equal(MemoryModel.of().loadMemories(root).length, 2);
});

test("上限：条数与单条字数都按上限裁剪", () => {
  const root = sandbox();
  for (let i = 0; i < MEMORY_MAX + 5; i += 1) {
    MemoryModel.of().addMemory(root, `卡点样本 ${i}：第 ${i} 次观测到的排队超时`, "blocker");
  }
  const entries = MemoryModel.of().loadMemories(root);
  assert.ok(entries.length <= MEMORY_MAX, `条数应不超过 ${MEMORY_MAX}，实际 ${entries.length}`);

  const long = "长".repeat(MEMORY_NOTE_MAX + 40);
  const made = MemoryModel.of().addMemory(root, long, "habit");
  assert.ok(made);
  assert.equal(made.note.length, MEMORY_NOTE_MAX, "单条描述应按上限截断");
});

test("时效淘汰：超过 TTL 的条目在读取时清理", () => {
  const root = sandbox();
  const old = new Date(Date.now() - (MEMORY_TTL_DAYS + 1) * DAY).toISOString();
  writeFileSync(
    MemoryModel.of().memoryPath(root),
    JSON.stringify({
      at: old,
      entries: [
        {
          id: "mem-old",
          kind: "blocker",
          keys: ["发霉卡点"],
          note: "发霉卡点",
          count: 1,
          first_at: old,
          last_at: old,
          last_dispatch: ""
        },
      ],
    }),
    "utf8",
  );
  assert.deepEqual(MemoryModel.of().loadMemories(root), []);
  assert.deepEqual(JSON.parse(readFileSync(MemoryModel.of().memoryPath(root), "utf8")).entries, [], "淘汰结果要落盘");
});

test("条目可编辑可删除，关键词随正文重算", () => {
  const root = sandbox();
  const made = MemoryModel.of().addMemory(root, "看板指标条上下文无读数时显示为 0", "blocker");
  assert.ok(made);

  const edited = MemoryModel.of().updateMemory(root, made.id, {
    note: "看板指标条在无读数时必须显示破折号而不是 0",
    kind: "habit"
  });
  assert.ok(edited);
  assert.equal(edited.kind, "habit");
  assert.ok(edited.keys.some((k) => k.includes("读数")) || edited.keys.length > 0);
  assert.equal(MemoryModel.of().updateMemory(root, made.id, {note: "   "}), null, "空正文不能保存");
  assert.equal(MemoryModel.of().updateMemory(root, "no-such-id", {note: "x"}), null);

  assert.equal(MemoryModel.of().deleteMemory(root, made.id), true);
  assert.equal(MemoryModel.of().deleteMemory(root, made.id), false, "重复删除返回 false");
  assert.equal(MemoryModel.of().loadMemories(root).length, 0);
});

test("删除留痕：相同正文不再被自动重新收录，人工新增可解除留痕", () => {
  const root = sandbox();
  const text = "本机装 node-gyp 依赖失败：缺 python3-dev，需先装系统包";
  const made = MemoryModel.of().addMemory(root, text, "blocker");
  assert.ok(made);
  assert.equal(MemoryModel.of().deleteMemory(root, made.id), true);
  assert.equal(MemoryModel.of().loadMemories(root).length, 0, "删除后条目从文件中移除");

  const again = MemoryModel.of().rememberLesson(root, text);
  assert.equal(again, null, "已删正文不再自动记录");
  assert.equal(MemoryModel.of().loadMemories(root).length, 0);

  /* 留痕要随文件落盘：模拟重启（primeMemory 重读文件）后同样生效。 */
  MemoryModel.of().primeMemory(root);
  assert.equal(MemoryModel.of().rememberLesson(root, text), null, "重启后留痕仍生效");

  /* 人工在面板重新新增同文条目：视为解除留痕，之后自动记录恢复。 */
  const remade = MemoryModel.of().addMemory(root, text, "blocker");
  assert.ok(remade, "人工新增不受留痕拦截");
  const rehit = MemoryModel.of().rememberLesson(root, "本机装 node-gyp 依赖失败：缺 python3-dev，需先装系统包");
  assert.ok(rehit, "解除留痕后自动记录恢复");
  assert.equal(rehit.id, remade.id);
});

test("派单前只注入相关条目，重复调用不叠加已注入内容", () => {
  const root = sandbox();
  MemoryModel.of().rememberLesson(root, "本机缺 python3-dev，装 node-gyp 依赖会失败");
  MemoryModel.of().rememberLesson(root, "清理临时目录时不要动别人的构建产物", "D-9");
  MemoryModel.of().primeMemory(root);

  const relevant = MemoryModel.of().memoriesFor(root, "装依赖又失败了，是不是缺 python3-dev");
  assert.equal(relevant.length, 1, "仅保留关键词命中的一条");

  const once = MemoryService.of().withLessons(root, "做这一单：装依赖");
  assert.match(once, /【项目记忆/);
  assert.match(once, /python3-dev/);
  assert.doesNotMatch(once, /构建产物/, "不相关条目不应进入提示词");

  const twice = MemoryService.of().withLessons(root, once);
  assert.equal(twice, once, "同一段正文重复注入应幂等");
});

test("与任务记录解耦：清空任务后记忆文件与条目数不变", () => {
  const root = sandbox("capitalist-mem-clear-");
  MemoryModel.of().addMemory(root, "用户习惯：报告先给结论", "habit");
  MemoryModel.of().addMemory(root, "踩坑记录：清理临时目录时不要动别人的构建产物", "blocker");
  const before = readFileSync(MemoryModel.of().memoryPath(root), "utf8");
  const snapshotBefore = MemoryModel.of().memorySnapshot(root);
  assert.equal(snapshotBefore.stats.count, 2);

  writeFileSync(join(root, ".capitalist", "ledger", "tasks.jsonl"), '{"id":"D-1"}\n', "utf8");
  writeFileSync(join(root, ".capitalist", "ledger", "events.jsonl"), '{"kind":"tick"}\n', "utf8");

  const res = ClearByBucketService.of().clearRuntimeLedger(root);
  assert.ok(res.moved >= 1, "任务与事件记录应被清理");
  assert.equal(existsSync(join(root, ".capitalist", "ledger", "tasks.jsonl")), false);
  assert.equal(existsSync(MemoryModel.of().memoryPath(root)), true, "记忆文件必须保留");
  assert.equal(readFileSync(MemoryModel.of().memoryPath(root), "utf8"), before, "清空任务不得改写记忆");
  assert.equal(MemoryModel.of().memorySnapshot(root).stats.count, 2, "条目数不变");
  assert.deepEqual(
    MemoryModel.of().memorySnapshot(root).entries.map((e) => e.note).sort(),
    snapshotBefore.entries.map((e) => e.note).sort(),
  );
});

test("长期习惯不按卡点 TTL 淘汰", () => {
  const root = sandbox("capitalist-mem-habit-ttl-");
  const old = new Date(Date.now() - (MEMORY_TTL_DAYS + 1) * DAY).toISOString();
  writeFileSync(
    MemoryModel.of().memoryPath(root),
    JSON.stringify({
      at: old,
      entries: [
        {
          id: "old-habit",
          kind: "habit",
          keys: ["定向测试"],
          note: "改代码只运行定向测试，不全量回归",
          count: 1,
          first_at: old,
          last_at: old,
          last_dispatch: "",
        },
      ],
    }),
    "utf8",
  );

  const entries = MemoryModel.of().loadMemories(root);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "habit");
});

test("通用习惯不依赖当前任务关键词，卡点仍按相关性注入", () => {
  const root = sandbox("capitalist-mem-habit-inject-");
  MemoryModel.of().addMemory(root, "改代码只运行定向测试，不全量回归", "habit");
  MemoryModel.of().rememberLesson(root, "派单附件误带：从会话历史里挑了旧截图", "D-1");

  const action = "修复登录接口的空指针问题";
  const injected = MemoryService.of().withLessons(root, action);
  assert.match(injected, /定向测试/);
  assert.doesNotMatch(injected, /旧截图/);

  const lines = MemoryService.of().memoryLines(root, "完全无关的任务描述");
  assert.ok(lines.some((line) => line.includes("定向测试")));
});

test("remember 动作写入习惯记忆，且不进入未处理派单列表", () => {
  const root = sandbox("capitalist-mem-remember-action-");
  const parsed = ParseReplyService.of().parseReply("好的。\nDO: remember 以后只跑定向测试");
  assert.equal(parsed.acts[0]?.action, "remember");

  const outcome = TurnDispatchService.of().dispatchSupervisorReply(
    root,
    {text: "以后改代码只跑定向测试"},
    {},
    {acts: [{action: "remember", arg: "改代码只运行定向测试，不全量回归"}]},
    {id: "U-remember-1", atts: []},
    [],
    "",
  );

  assert.equal(outcome.settleAction, "remember");
  assert.match(outcome.applied, /已记入习惯记忆/);
  const entries = MemoryModel.of().loadMemories(root);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "habit");

  const settled = ChatSettleService.of().settleChat(root, {
    msg_id: "U-remember-1",
    verdict: "answered_only",
    text: "以后不要跑全量测试",
    action: "remember",
  });
  assert.equal(settled.unhandled, false);
});

test("渲染约束时去掉正文末尾自带标点，不出现连续句号", () => {
  const at = "2026-12-24T04:00:00.000Z";
  const entries = [
    {id: "m1", kind: "habit", keys: ["渲染"], note: "按规格逐项核对还原度。", count: 1, first_at: at, last_at: at, last_dispatch: ""},
    {id: "m2", kind: "blocker", keys: ["依赖"], note: "本机缺 python3-dev", count: 2, first_at: at, last_at: at, last_dispatch: ""},
  ];
  const text = MemoryService.of().renderMemoryConstraints(entries);
  assert.match(text, /^【项目记忆】\n按以下要求执行：\n- 按规格逐项核对还原度$/m, "习惯条目去除末尾标点，且不再逐条重复执行指令");
  assert.match(text, /^【项目卡点】相关任务先核对问题是否仍存在；仍存在则不要重复尝试，并写明原因：\n- 本机缺 python3-dev（已发生 2 次，最近 2026-12-24）$/m, "卡点保留发生次数，引导句统一置于块标题");
  assert.doesNotMatch(text, /。。/);
});
