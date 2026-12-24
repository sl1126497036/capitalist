/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

process.env.CAPITALIST_USAGE_BALANCE = "0";

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync, mkdtempSync, readFileSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {SessionLaneService} = require("../dist/service/judge/SessionLaneService.js");
const {LaneStateService} = require("../dist/service/judge/LaneStateService.js");
const {ReapService} = require("../dist/service/loop/worker/ReapService.js");
const {WindowConfigService} = require("../dist/service/context/WindowConfigService.js");

// 为某个任务会话指定生效窗口；无模型真实窗口时该值直接作为分母。
function setTaskWindow(root, base, window) {
  WindowConfigService.of().writeCtxWindow(root, window, base);
}

function emptyRoot() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-lane-rot-"));
  mkdirSync(join(root, ".capitalist", "sessions"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "workers"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "runtime"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "ledger"), {recursive: true});
  mkdirSync(join(root, ".capitalist", ".root"), {recursive: true});
  return root;
}

/* 会话按派单隔离：基名带派单标识（去除 `D-` 前缀后 slug 化），所有断言以此为准。 */
const BASE = "capitalist-mwkqez4me4j";
/* 会话 id 是 v4 UUID，与 base 无字符串包含关系。断言用正则匹配 UUID，不假设具体取值。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const idOf = () => UUID_RE;

function aDispatch() {
  return {id: "D-mwkqez4me4j", shard: "x", action: "把这件事做完"};
}

function laneEvents(root) {
  let text = "";
  try {
    text = readFileSync(join(root, ".capitalist", "ledger", "events.jsonl"), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((e) => e.event === "lane_rotated");
}

test("运行中写回的占用超过 0.6：下一次派单开启新代且不续接", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);
  assert.strictEqual(first.resume, false, "首次没有可续接的会话");

  // 该任务显式使用 300k 窗口，换代线 = 300k × 0.6 = 180k。
  setTaskWindow(root, BASE, 300_000);
  // 进程仍在运行时刷新得到的数值。
  SessionLaneService.of().recordLaneUsage(root, first.id, {
    context_used: 200_000,
    context_window: 300_000,
  });
  assert.strictEqual(LaneStateService.of().laneTooFull(SessionLaneService.of().readLane(root, BASE), root), true);

  const next = SessionLaneService.of().pickLane(root, d);
  assert.strictEqual(next.resume, false, "已满的会话不再接收新派单");
  assert.match(next.id, idOf(), "须开启新代，而非续接旧会话");

  const st = SessionLaneService.of().readLane(root, BASE);
  assert.strictEqual(st.gen, 1);
  assert.strictEqual(st.ctx_used, null, "新代的占用数值从零开始");

  const [ev] = laneEvents(root);
  assert.ok(ev, "开启新代须产生 lane_rotated 事件");
  assert.strictEqual(ev.base, BASE);
  assert.strictEqual(ev.from_gen, 0);
  assert.strictEqual(ev.to_gen, 1);
  assert.strictEqual(ev.ctx_used, 200_000, "事件须包含上一代的最终占用");
  assert.strictEqual(ev.limit, 180_000, "事件须包含判定用的阈值");
  assert.strictEqual(ev.why, "ctx_full");
});

test("占用恰为 0.6 即视为满（阈值为 >=，而非 >）", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);
  setTaskWindow(root, BASE, 300_000);
  SessionLaneService.of().recordLaneUsage(root, first.id, {
    context_used: 180_000,
    context_window: 300_000,
  });
  assert.strictEqual(LaneStateService.of().laneTooFull(SessionLaneService.of().readLane(root, BASE), root), true);
  const next = SessionLaneService.of().pickLane(root, d);
  assert.strictEqual(next.resume, false);
  assert.match(next.id, idOf());
});

test("数值低于 0.6 仍然续接，判定逻辑不影响正常会话", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);
  setTaskWindow(root, BASE, 300_000);
  SessionLaneService.of().recordLaneUsage(root, first.id, {
    context_used: 179_999,
    context_window: 300_000,
  });
  const next = SessionLaneService.of().pickLane(root, d);
  assert.strictEqual(next.resume, true);
  assert.match(next.id, idOf());
  assert.strictEqual(next.id, first.id, "续接沿用同一会话 id，不生成新后缀");
});

test("会话被存活进程占用：不换代，返回阻塞标记，占用消失后照常续接", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);
  assert.strictEqual(first.resume, false);

  const blocked = SessionLaneService.of().pickLane(root, d, (id) => id === first.id);
  assert.strictEqual(blocked.id, first.id, "占用期间不应变更会话");
  assert.strictEqual(blocked.resume, true);
  assert.ok(blocked.blockedBy, "须给出阻塞原因");
  const stBlocked = SessionLaneService.of().readLane(root, BASE);
  assert.strictEqual(stBlocked.current, first.id, "占用期间不得开启新代");
  assert.strictEqual(stBlocked.resumes ?? 0, 0, "未启动的一轮不计入续接次数");

  const after = SessionLaneService.of().pickLane(root, d, () => false);
  assert.strictEqual(after.id, first.id);
  assert.strictEqual(after.resume, true);
  assert.strictEqual(after.blockedBy, undefined);
});

test("开启新代后，旧代晚到的数值不影响新代判定", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);
  setTaskWindow(root, BASE, 300_000);
  SessionLaneService.of().recordLaneUsage(root, first.id, {context_used: 200_000, context_window: 300_000});
  const next = SessionLaneService.of().pickLane(root, d);
  SessionLaneService.of().recordLaneUsage(root, first.id, {context_used: 290_000, context_window: 300_000});
  const st = SessionLaneService.of().readLane(root, BASE);
  assert.strictEqual(st.current, next.id);
  assert.strictEqual(st.ctx_used, null, "上一代的终值不得计入新代");
});

test("运行中按日志增量刷新占用：无需等待进程退出即可判定占用已满并开启新代", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);
  // 用户为该任务显式选择 1M 窗口；默认规则会封到 600k，这里验证显式设置优先生效。
  setTaskWindow(root, BASE, 1_000_000);

  // 一个仍在运行的 worker：记录中 status=running，日志中含宿主上下文数值。
  // per-worker 目录结构：workers/<id>/record.json + output.log，索引在 .root/index.jsonl。
  const id = "7";
  const workerDir = join(root, ".capitalist", "workers", id);
  const log = join(workerDir, "output.log");
  mkdirSync(workerDir, {recursive: true});
  mkdirSync(join(root, ".capitalist", ".root"), {recursive: true});
  writeFileSync(join(root, ".capitalist", ".root", "index.jsonl"), `${JSON.stringify({id})}\n`);
  writeFileSync(
    join(workerDir, "record.json"),
    JSON.stringify({
      id,
      host: "claude",
      pid: process.pid,
      session: id,
      dispatch: d.id,
      stage: "U1",
      shard: "x",
      started_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
      heartbeat_ts: Date.now() / 1000,
      status: "running",
      log,
      ai_session: first.id,
    }),
  );
  writeFileSync(
    log,
    `${JSON.stringify({
      type: "assistant",
      __timestamp: "2026-11-04T10:00:00Z",
      _meta: {"vendor.ai/contextUsed": 700_000},
      message: {id: "m1", model: "deepseek-v4.1-flash", usage: {input_tokens: 10}},
    })}\n`,
  );

  // 进程未退出，仅有日志增长，此即“运行中”的表现。
  ReapService.of().refreshLaneUsage(root, []);

  const st = SessionLaneService.of().readLane(root, BASE);
  assert.strictEqual(st.current, first.id);
  assert.strictEqual(st.ctx_used, 700_000, "运行中的数值必须写入会话");
  assert.strictEqual(LaneStateService.of().laneTooFull(st, root), true, "700k 必须超过本代阈值（1M 窗口的六成）");

  const next = SessionLaneService.of().pickLane(root, d, (sessionId) => sessionId === first.id);
  assert.strictEqual(next.resume, false, "进程仍在运行但并发已满：不得再接收新派单");
  assert.match(next.id, idOf(), "下一次派单须开启新代");

  const [ev] = laneEvents(root);
  assert.ok(ev, "开启新代须产生事件");
  assert.strictEqual(ev.ctx_used, 700_000);
  assert.strictEqual(ev.limit, 600_000);
});

test("未单独设置窗口时按默认 600k 的 60%（360k）换代", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);

  SessionLaneService.of().recordLaneUsage(root, first.id, {
    context_used: 360_000,
    context_window: 600_000,
  });
  const st = SessionLaneService.of().readLane(root, BASE);
  assert.strictEqual(LaneStateService.of().laneLimit(st, root), 360_000);
  assert.strictEqual(LaneStateService.of().laneTooFull(st, root), true);

  const next = SessionLaneService.of().pickLane(root, d);
  assert.strictEqual(next.resume, false);
  const [ev] = laneEvents(root);
  assert.strictEqual(ev.limit, 360_000);
});

test("任务窗口设置跨换代与重派派发序沿用，换代事件阈值不变", () => {
  const root = emptyRoot();
  const base4 = "capitalist-4";
  const first = SessionLaneService.of().pickLane(root, {id: "4-1", action: "做事"});
  setTaskWindow(root, base4, 300_000);

  SessionLaneService.of().recordLaneUsage(root, first.id, {context_used: 200_000, context_window: 300_000});
  const gen1 = SessionLaneService.of().pickLane(root, {id: "4-1", action: "做事"});
  assert.strictEqual(gen1.resume, false, "达到 180k 阈值后换代");

  // 重派产生新派发序 4-2，但任务基名不变，窗口设置与阈值沿用。
  assert.strictEqual(
    LaneStateService.of().laneLimit(SessionLaneService.of().readLane(root, base4), root),
    180_000,
  );
  SessionLaneService.of().recordLaneUsage(root, gen1.id, {context_used: 200_000, context_window: 300_000});
  const gen2 = SessionLaneService.of().pickLane(root, {id: "4-2", action: "继续"});
  assert.strictEqual(gen2.resume, false, "重派后仍按同一任务窗口判定并换代");

  const limits = laneEvents(root).map((e) => e.limit);
  assert.deepStrictEqual(limits, [180_000, 180_000]);
});

test("不同任务的窗口设置互相隔离", () => {
  const root = emptyRoot();
  SessionLaneService.of().pickLane(root, {id: "5-1", action: "甲"});
  SessionLaneService.of().pickLane(root, {id: "6-1", action: "乙"});
  setTaskWindow(root, "capitalist-5", 300_000);
  setTaskWindow(root, "capitalist-6", 1_000_000);

  const limit5 = LaneStateService.of().laneLimit(
    SessionLaneService.of().readLane(root, "capitalist-5"), root,
  );
  const limit6 = LaneStateService.of().laneLimit(
    SessionLaneService.of().readLane(root, "capitalist-6"), root,
  );
  assert.strictEqual(limit5, 180_000);
  assert.strictEqual(limit6, 600_000);
});

test("距上次模型回复超过 1 小时：即使占用未满也开启新代，不续接陈旧上下文", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);
  assert.strictEqual(first.resume, false);

  SessionLaneService.of().recordLaneUsage(root, first.id, {
    context_used: 10_000,
    context_window: 300_000,
  });

  const st = SessionLaneService.of().readLane(root, BASE);
  const old = new Date(Date.now() - 7200_000).toISOString();
  st.at = old;
  st.reply_at = old;
  writeFileSync(join(root, ".capitalist", "sessions", `${BASE}.json`), JSON.stringify(st, null, 1));

  const next = SessionLaneService.of().pickLane(root, d);
  assert.strictEqual(next.resume, false, "超过续接时限不得续接");
  assert.match(next.id, idOf(), "超过续接时限须开启新代");

  const [ev] = laneEvents(root);
  assert.ok(ev, "换代要记录事件");
  assert.strictEqual(ev.why, "ctx_stale", "换代原因记为超过续接时限");
});

test("会话记录近期更新，但模型超过 1 小时未回复：按回复时间判定，仍开启新代", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);

  SessionLaneService.of().recordLaneUsage(root, first.id, {
    context_used: 10_000,
    context_window: 300_000,
  });

  // 启动和占用写回会刷新 `at`；缓存是否仍可命中取决于模型最后一次回复，不受这两类写回影响。
  const st = SessionLaneService.of().readLane(root, BASE);
  st.reply_at = new Date(Date.now() - 7200_000).toISOString();
  writeFileSync(join(root, ".capitalist", "sessions", `${BASE}.json`), JSON.stringify(st, null, 1));

  const next = SessionLaneService.of().pickLane(root, d);
  assert.strictEqual(next.resume, false, "应按模型最后回复时间判定，不受启动刷新影响");
});

test("会话记录 `at` 较旧，但模型近期回复过：缓存仍可命中，照常续接", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);

  SessionLaneService.of().recordLaneUsage(root, first.id, {
    context_used: 10_000,
    context_window: 300_000,
  });

  const st = SessionLaneService.of().readLane(root, BASE);
  st.at = new Date(Date.now() - 7200_000).toISOString();
  writeFileSync(join(root, ".capitalist", "sessions", `${BASE}.json`), JSON.stringify(st, null, 1));

  const next = SessionLaneService.of().pickLane(root, d);
  assert.strictEqual(next.resume, true, "模型近期有回复，续接可命中缓存");
  assert.strictEqual(next.id, first.id);
});

test("会话在 1 小时窗内且占用未满：正常续接", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);
  SessionLaneService.of().recordLaneUsage(root, first.id, {
    context_used: 10_000,
    context_window: 300_000,
  });
  const next = SessionLaneService.of().pickLane(root, d);
  assert.strictEqual(next.resume, true);
  assert.match(next.id, idOf());
  assert.strictEqual(next.id, first.id);
});

test("占用始终未知：不会无限续接，达到上限后开启新代", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);

  // 宿主不写 usage 的进程：ctx_used 始终为 null（退出回调也无法取得数值）。
  let resumes = 0;
  let rotated = null;
  for (let i = 0; i < 12; i += 1) {
    const got = SessionLaneService.of().pickLane(root, d);
    if (got.resume) {
      resumes += 1;
      continue;
    }
    rotated = got;
    break;
  }

  assert.ok(rotated, "ctx_used=null 不能成为永远续接的理由");
  assert.ok(resumes <= 3, `同一代最多续接 3 次，实际 ${resumes}`);
  assert.match(rotated.id, idOf());
  assert.strictEqual(SessionLaneService.of().readLane(root, BASE).gen, 1);

  const [ev] = laneEvents(root);
  assert.ok(ev);
  assert.strictEqual(ev.ctx_used, null, "未知占用同样记录事件，ctx_used 写入 null");
  /*
   * 换代原因分两类：续接次数到达上限记 `ctx_unknown`；续接过一次仍未找到宿主会话文件
   * 记 `session_missing`。后者更早阻止“续接一条不存在的会话”，同样满足本用例要遵循的
   * “ctx_used=null 不能成为永远续接的理由”。
   */
  assert.ok(
    ev.why === "ctx_unknown" || ev.why === "session_missing",
    `换代原因应为占用未知或会话缺失，实际 ${ev.why}`,
  );
});

test("未知占用的续接上限按代重置：新一代重新计数", () => {
  const root = emptyRoot();
  const d = aDispatch();
  SessionLaneService.of().pickLane(root, d);
  let gen = 0;
  let sinceRotate = 0;
  let maxRun = 0;
  for (let i = 0; i < 30; i += 1) {
    const got = SessionLaneService.of().pickLane(root, d);
    if (got.resume) {
      sinceRotate += 1;
      maxRun = Math.max(maxRun, sinceRotate);
      continue;
    }
    gen += 1;
    assert.match(got.id, idOf());
    sinceRotate = 0;
  }
  assert.ok(maxRun <= 3, `每代续接次数必须有界，实际最长 ${maxRun}`);
  assert.ok(gen >= 6, `30 次派单中须产生多代，实际 ${gen}`);
  assert.strictEqual(SessionLaneService.of().readLane(root, BASE).gen, gen);
});

test("同阶段、同标签、无分片的两张派单：会话必须互相独立", () => {
  const root = emptyRoot();
  /* 对应线上出现问题的形态：同一阶段下多张派单，分片为空，分类标签相同。 */
  const a = {id: "D-mwkqez4me4j", stage: "T", shard: "", tags: ["supervisor-copy"], action: "第一件事"};
  const b = {id: "D-mwkqvjqpf2a", stage: "T", shard: "", tags: ["supervisor-copy"], action: "第二件事"};

  const sa = SessionLaneService.of().pickLane(root, a);
  const sb = SessionLaneService.of().pickLane(root, b);
  assert.notStrictEqual(sa.id, sb.id, "不同派单不得写入同一条会话");
  assert.match(sa.id, idOf());
  assert.match(sb.id, idOf());
  assert.strictEqual(sb.resume, false, "另一张派单的会话不得被续接");
});

test("同一派单重开后续接原会话，不因隔离而丢失上下文", () => {
  const root = emptyRoot();
  const d = aDispatch();
  const first = SessionLaneService.of().pickLane(root, d);
  const again = SessionLaneService.of().pickLane(root, d);
  assert.strictEqual(again.id, first.id, "派单重开须续接原会话");
  assert.strictEqual(again.resume, true);
});

test("派单 id 缺失时才退回阶段与分片派生（兼容旧数据）", () => {
  const root = emptyRoot();
  const got = SessionLaneService.of().pickLane(root, {stage: "U1", shard: "x", action: "无 id 的历史单"});
  assert.match(got.id, idOf());
});

test("清理 .capitalist 后重建：会话 id 生成全新后缀，不沿用旧会话", () => {
  // 两个独立任务根等价于“清理 .capitalist 后重建”：会话映射表各自独立，base 相同但须生成不同后缀。
  const rootA = emptyRoot();
  const rootB = emptyRoot();
  const d = aDispatch();

  const first = SessionLaneService.of().pickLane(rootA, d);
  const again = SessionLaneService.of().pickLane(rootB, d);

  assert.match(first.id, idOf());
  assert.match(again.id, idOf());
  assert.notStrictEqual(again.id, first.id, "重建后必须生成全新会话 id，不沿用旧会话");
  assert.strictEqual(again.resume, false, "重建后视为首次，不续接");
});

test("同任务重派（派发序 4-1 → 4-2）复用同一会话，派发序不进基名", () => {
  const root = emptyRoot();
  const a = {id: "4-1", stage: "S0", shard: "", action: "把这件事做完"};
  const b = {id: "4-2", stage: "S0", shard: "", action: "把这件事做完"};

  const sa = SessionLaneService.of().pickLane(root, a);
  const sb = SessionLaneService.of().pickLane(root, b);

  // 派发序不进基名：两次派发使用同一 base（capitalist-s0-4），续接同一会话。
  assert.strictEqual(sa.resume, false, "首次派发开启新会话");
  assert.strictEqual(sb.resume, true, "重派续接同一会话");
  assert.strictEqual(sb.id, sa.id, "重派沿用同一会话 id，不新建文件");
});
