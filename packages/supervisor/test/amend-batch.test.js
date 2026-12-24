/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 批量追加：解析、按单匹配、逐条投递与拒绝规则。
 *
 * 判据取批量追加的三类示例与无法判断的情形：
 *   1. 点名单张 / 点名多张 / 按范围表述，归入哪几张、不归入哪几张；
 *   2. 未匹配、歧义、依据不匹配时一条都不写，并给出可读原因；
 *   3. 动作执行后任务总数不变，目标单的正文与验收判据不被改写。
 *
 * 端到端用例使用真实对话路由（替身 CLI 回模型动作行），再执行一轮调度让 `amend` 执行器落投递。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DirectivesModel} = require("../dist/model/dispatch/DirectivesModel.js");
const {DirectivesService} = require("../dist/service/loop/DirectivesService.js");
const {AmendTargetRules} = require("../dist/model/rules/AmendTargetRules.js");
const {ParseReplyService} = require("../dist/service/channel/ParseReplyService.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {TaskStateModel} = require("../dist/model/record/TaskStateModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const {BoardServer} = require("../dist/api/board/BoardServer.js");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
/** 批量追加用的示例记录：三张进行中、两张已结束。 */
const ROWS = [
  {id: "1-1", status: "claimed", shard: "ui", title: "设计稿：顶栏布局", action: "按设计稿改顶栏布局"},
  {id: "2-1", status: "open", shard: "data", title: "设计稿：数据表字段", action: "按设计稿补数据表字段"},
  {id: "3-1", status: "open", shard: "api", title: "修复登录接口 500", action: "修登录接口 500"},
  {
    id: "4-1",
    status: "done",
    shard: "ui",
    title: "设计稿：空状态插图",
    action: "出空状态插图",
    acceptance: "三档宽度截图"
  },
  {id: "5-1", status: "failed", shard: "ui", title: "设计稿：暗色主题", action: "做暗色主题"},
];

function cands(rows = ROWS) {
  return AmendTargetRules.of().amendCandidatesOf(rows.map((r) => ({...r})));
}

function plan(over) {
  return AmendTargetRules.of().planAmend({
    text: "去掉渐变，改纯色底",
    targets: undefined,
    status: undefined,
    scope: undefined,
    why: undefined,
    candidates: cands(),
    ...over,
  });
}

test("解析：TARGETS / STATUS / SCOPE / WHY 各归各的 DO", () => {
  const r = ParseReplyService.of().parseReply(
    [
      "已安排。",
      "DO: amend 去掉渐变，改纯色底",
      "TARGETS: #01, #02",
      "WHY: #01 标题“设计稿：顶栏布局”；#02 标题“设计稿：数据表字段”",
      "STATUS: 未结束",
      "SCOPE: 后面所有设计单",
      "DO: amend 报错文案写清处理人和下一步",
      "TARGETS: #03",
      "WHY: #03 标题“修复登录接口 500”",
    ].join("\n"),
  );
  assert.equal(r.acts.length, 2);
  assert.deepEqual(r.acts[0].targets, ["#01", "#02"]);
  assert.equal(r.acts[0].status, "未结束");
  assert.equal(r.acts[0].scope, "后面所有设计单");
  assert.match(String(r.acts[0].why), /顶栏布局/);
  assert.deepEqual(r.acts[1].targets, ["#03"]);
  assert.equal(r.acts[1].status, undefined, "第二处未写状态，不沿用第一处");
});

test("示例 A：点名一张派单时仅归入对应派单", () => {
  const p = plan({
    targets: ["#02"],
    why: "#02 标题“设计稿：数据表字段”",
  });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.deepEqual(p.targets.map((t) => t.id), ["2-1"]);
  assert.equal(p.targets[0].reopen, false);
});

test("示例 B：点名多张按书写顺序逐条投递", () => {
  const a = plan({
    targets: ["#01", "#02"],
    status: "未结束",
    why: "#01 标题“设计稿：顶栏布局”；#02 标题“设计稿：数据表字段”",
  });
  const b = plan({
    text: "报错文案写清处理人和下一步",
    targets: ["#03"],
    status: "未结束",
    why: "#03 标题“修复登录接口 500”",
  });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.deepEqual(a.targets.map((t) => t.id), ["1-1", "2-1"]);
  assert.deepEqual(b.targets.map((t) => t.id), ["3-1"]);
});

test("示例 C：范围表述归入两张进行中的设计派单，已结束的仅列出不投递", () => {
  const p = plan({
    text: "交付前附 375/768/1440 三档宽度截图",
    targets: ["#01", "#02"],
    status: "未结束",
    scope: "后面所有设计单",
    why: "#01 标题“设计稿：顶栏布局”含“设计”；#02 标题“设计稿：数据表字段”含“设计”",
  });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.deepEqual(p.targets.map((t) => t.id), ["1-1", "2-1"], "按任务号升序");
  assert.ok(!p.targets.some((t) => t.no === 3), "#03 不是设计类派单，不得命中");
});

test("示例 D：范围表述没有清单时一条都不写，并说明清单要求", () => {
  const p = plan({text: "所有设计单都补上这条", targets: undefined, scope: "所有设计单"});
  assert.equal(p.ok, false);
  assert.match(p.reasons.join("；"), /缺少 TARGETS 清单/);
});

test("示例 E：同一处点名既有进行中又有已结束，且未写明状态时按组列出", () => {
  const p = plan({
    targets: ["#01", "#04"],
    why: "#01 标题“设计稿：顶栏布局”；#04 标题“设计稿：空状态插图”",
  });
  assert.equal(p.ok, false);
  const why = p.reasons.join("；");
  assert.match(why, /未结束 1 张/, why);
  assert.match(why, /已结束 1 张/, why);
});

test("未匹配：编号不存在、缺少 WHY、依据不匹配、all 简写均拒绝", () => {
  const none = plan({targets: ["#07"], why: "#07 标题“不存在”"});
  assert.equal(none.ok, false);
  assert.match(none.reasons.join("；"), /#07 候选表中没有该编号的派单/);

  const noWhy = plan({targets: ["#02"]});
  assert.equal(noWhy.ok, false);
  assert.match(noWhy.reasons.join("；"), /未给出可核对的命中依据/);

  const wrong = plan({targets: ["#02"], why: "#02 看起来像设计单"});
  assert.equal(wrong.ok, false);
  assert.match(wrong.reasons.join("；"), /无法找到/);

  const all = plan({targets: ["all"], why: "#01 标题“设计稿：顶栏布局”"});
  assert.equal(all.ok, false);
  assert.match(all.reasons.join("；"), /只认编号清单/);
});

test("已结束：解析层未判定重跑则不投，判定重跑才标记 reopen", () => {
  const noRun = plan({
    targets: ["#05"],
    status: "全部",
    why: "#05 标题“设计稿：暗色主题”",
  });
  assert.equal(noRun.ok, false);
  assert.match(noRun.reasons.join("；"), /已结束，追加不会执行/);

  // 判定来自解析层（`RERUN:` 行），正文措辞不影响结论：这条正文没有任何“重做”字样。
  const rerun = plan({
    text: "暗色主题再加上新的对比度要求",
    targets: ["#05"],
    status: "全部",
    why: "#05 标题“设计稿：暗色主题”",
    rerun: true,
  });
  assert.equal(rerun.ok, true, JSON.stringify(rerun));
  assert.equal(rerun.targets[0].reopen, true);

  const conflict = plan({
    targets: ["#05"],
    status: "未结束",
    why: "#05 标题“设计稿：暗色主题”",
  });
  assert.equal(conflict.ok, false);
  assert.match(conflict.reasons.join("；"), /与状态条件“未结束”冲突/);
});

test("同号多张进行中：判为歧义，不挑最新", () => {
  const rows = [
    ...ROWS,
    {id: "2-2", status: "claimed", shard: "data", title: "设计稿：数据表字段", action: "同上"},
  ];
  const p = AmendTargetRules.of().planAmend({
    text: "改一下",
    targets: ["#02"],
    status: "未结束",
    scope: undefined,
    why: "#02 标题“设计稿：数据表字段”",
    candidates: AmendTargetRules.of().amendCandidatesOf(rows),
  });
  assert.equal(p.ok, false);
  assert.match(p.reasons.join("；"), /2 张进行中单（2-1、2-2）/);
});

/* 端到端：真实对话路由 + 调度执行器。 */

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-amend-batch-"));
  RootInitModel.of().createTaskRoot({target: "批量追加测试", policySpec: "minimal", root});
  mkdirSync(join(root, ".capitalist", ".root"), {recursive: true});
  for (const r of ROWS) {
    DispatchWriteModel.of().appendDispatch(root, {
      id: r.id,
      at: new Date().toISOString(),
      stage: "S0",
      shard: r.shard,
      status: r.status,
      action: r.action,
      title: r.title,
      lineage: r.id,
      ...(r.acceptance ? {acceptance: r.acceptance} : {}),
      ...(r.status === "done" || r.status === "failed" ? {done_at: new Date().toISOString()} : {}),
    });
  }
  return root;
}

/** 替身 CLI：将每一行作为一段正文增量推送。 */
function fakeCli(dir, lines) {
  const file = join(dir, "fake-chat-cli.cjs");
  const out = lines
    .map((t) => {
      const frame = JSON.stringify({
        type: "stream_event",
        event: {type: "content_block_delta", delta: {type: "text_delta", text: `${t}\n`}},
      });
      return `process.stdout.write(${JSON.stringify(frame)}+"\\n");`;
    })
    .join("\n");
  writeFileSync(file, out, "utf8");
  return file;
}

async function say(root, cli, text) {
  const served = await BoardServer.of().serveBoard({
    root, port: 0, out: () => {
    }
  });
  const base = new URL(`http://127.0.0.1:${served.server.address().port}`);
  const key = readFileSync(join(root, ".capitalist", "board", "key"), "utf8").trim();
  const headers = {
    cookie: `supervisor_board_key=${key}`,
    "x-capitalist-client": "board",
    origin: base.origin,
    "content-type": "application/json",
  };
  const saved = process.env.CAPITALIST_WORKER_BIN;
  process.env.CAPITALIST_WORKER_BIN = cli;
  try {
    const res = await fetch(`${base.origin}/api/capitalist-chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({text, thread: "", via: ""}),
    });
    assert.equal(res.status, 200, `对话接口应 200：${res.status}`);
    await res.text();
  } finally {
    if (saved === undefined) delete process.env.CAPITALIST_WORKER_BIN;
    else process.env.CAPITALIST_WORKER_BIN = saved;
    served.close();
  }
}

async function runDirectives(root) {
  await __testing.applySupervisorDirectives({
    root,
    policy: {data: {}},
    state: TaskStateModel.of().load(root),
    wopts: {},
    concurrency: null,
    out: () => {
    },
  });
}

function eventsOf(root, name) {
  const file = join(root, ".capitalist", "ledger", "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => String(e.event ?? "") === name);
}

test("端到端：点名多张逐条投递，其他派单均不投递，任务数与正文不变", async () => {
  const root = sandbox();
  const before = DispatchReadsModel.of().readDispatches(root);
  const beforeHash = (list) =>
    JSON.stringify(list.map((d) => [d.id, d.action, d.acceptance ?? "", d.status]));
  const cli = fakeCli(root, [
    "已按清单追加。",
    "DO: amend 去掉渐变，改纯色底",
    "TARGETS: #01, #02",
    "WHY: #01 标题“设计稿：顶栏布局”；#02 标题“设计稿：数据表字段”",
    "STATUS: 未结束",
    "DO: amend 报错文案写清处理人和下一步",
    "TARGETS: #03",
    "WHY: #03 标题“修复登录接口 500”",
  ]);
  await say(root, cli, "#01 和 #02 都别用渐变，改纯色；另外 #03 的报错文案要写清楚该找谁。");

  const recs = DirectService.of().listSupervisorDirectives(root);
  assert.equal(recs.length, 3, `应写 3 条指令，实际 ${recs.length}`);
  assert.deepEqual(recs.map((r) => r.target), ["1-1", "2-1", "3-1"], "一条指令对应一张派单，顺序与书写一致");
  assert.deepEqual(recs.map((r) => r.batch_seq), [1, 2, 3], "batch_seq 连续");
  assert.ok(recs.every((r) => r.batch_id), "共享批次");
  assert.equal(new Set(recs.map((r) => r.batch_id)).size, 1);
  assert.match(recs[0].arg, /^#01 去掉渐变/);
  assert.match(recs[2].arg, /^#03 报错文案/);

  await runDirectives(root);

  const direct = DirectivesModel.of().listDirectives(root);
  assert.equal(direct.length, 3, "三张派单各一条投递");
  const byTarget = new Map(direct.map((d) => [String(d.target), d]));
  assert.equal(byTarget.size, 3);
  assert.match(String(byTarget.get("1-1").text), /去掉渐变/);
  assert.match(String(byTarget.get("2-1").text), /去掉渐变/);
  assert.match(String(byTarget.get("3-1").text), /报错文案/);
  assert.ok(!String(byTarget.get("1-1").text).includes("报错文案"), "#01 不应收到 #03 的那段内容");
  assert.equal(
    direct.filter((d) => String(d.target) === "4-1" || String(d.target) === "5-1").length,
    0,
    "已结束且未被点名的派单不落",
  );

  assert.equal(beforeHash(DispatchReadsModel.of().readDispatches(root)), beforeHash(before), "目标单的正文 / 验收 / 状态不变");
  const tasksFile = join(root, ".capitalist", "ledger", "tasks.jsonl");
  assert.equal(existsSync(tasksFile), false, "进行中追加不新建任务项");
});

test("端到端：范围表述落两张，SCOPE 与 WHY 在指令记录中可回查", async () => {
  const root = sandbox();
  const cli = fakeCli(root, [
    "已按范围追加。",
    "DO: amend 交付前附 375/768/1440 三档宽度截图",
    "TARGETS: #01, #02",
    "STATUS: 未结束",
    "SCOPE: 后面所有设计单",
    "WHY: #01 标题“设计稿：顶栏布局”；#02 标题“设计稿：数据表字段”",
  ]);
  await say(root, cli, "后面所有设计单都补一条：交付前附三档宽度截图。");

  const recs = DirectService.of().listSupervisorDirectives(root);
  assert.deepEqual(recs.map((r) => r.target), ["1-1", "2-1"]);
  assert.ok(recs.every((r) => r.scope === "后面所有设计单"), "SCOPE 随记录留档");
  assert.ok(recs.every((r) => String(r.why).includes("设计稿")), "WHY 随记录留档");

  await runDirectives(root);
  const direct = DirectivesModel.of().listDirectives(root);
  assert.equal(direct.length, 2, "只投两张");
  assert.equal(direct.filter((d) => String(d.target) === "3-1").length, 0, "#03 不是设计类派单，不落");
});

test("端到端：范围没有清单或编号对不上时 0 条投递，并在处置记录里说明原因", async () => {
  const root = sandbox();
  const cli = fakeCli(root, [
    "没有可落的单。",
    "DO: amend 所有设计单都补上这条",
    "SCOPE: 所有设计单",
  ]);
  await say(root, cli, "所有设计单都补上这条。");

  assert.equal(DirectService.of().listSupervisorDirectives(root).length, 0, "没有清单不写任何指令");
  await runDirectives(root);
  assert.equal(DirectivesModel.of().listDirectives(root).length, 0, "没有投递");

  const settled = eventsOf(root, "chat_settled");
  const err = String(settled[settled.length - 1]?.error ?? "");
  assert.match(err, /缺少 TARGETS 清单/, `处置记录应说明原因：${err}`);

  const cli2 = fakeCli(root, [
    "清单里有不存在的单。",
    "DO: amend 去掉渐变",
    "TARGETS: #07",
    "WHY: #07 标题“不存在”",
  ]);
  await say(root, cli2, "#07 也按这个改。");
  assert.equal(DirectService.of().listSupervisorDirectives(root).length, 0, "编号不存在时整处不写");
  const settled2 = eventsOf(root, "chat_settled");
  assert.match(String(settled2[settled2.length - 1]?.error ?? ""), /#07 候选表中没有该编号的派单/);
});

test("端到端：已结束且明确重跑时开一张新派单投递，原派单与任务号不变", async () => {
  const root = sandbox();
  const cli = fakeCli(root, [
    "已重开并追加。",
    "DO: amend 暗色主题按新的对比度重做",
    "TARGETS: #05",
    "STATUS: 全部",
    "WHY: #05 标题“设计稿：暗色主题”",
    "RERUN: yes",
  ]);
  await say(root, cli, "已验收的也改一版并重跑 #05。");

  await runDirectives(root);

  const rows = DispatchReadsModel.of().readDispatches(root);
  const old = rows.find((d) => d.id === "5-1");
  assert.equal(old.status, "failed", "旧派单终态不变");
  const fresh = rows.filter((d) => /^5-\d+$/.test(String(d.id)) && d.id !== "5-1");
  assert.equal(fresh.length, 1, `应只开一张新派单，实际 ${fresh.length}`);
  assert.equal(String(fresh[0].status), "open");

  const direct = DirectivesModel.of().listDirectives(root);
  assert.equal(direct.length, 1);
  assert.equal(String(direct[0].target), String(fresh[0].id), "投递指向新派单");
  assert.equal(eventsOf(root, "directive_reopen").length, 1, "重开留一条审计事件");
});

test("端到端：同一消息两处命中同一已结束派单，只开一张新派单，两处都投到新派单", async () => {
  const root = sandbox();
  const before = DispatchReadsModel.of().readDispatches(root).filter((d) => /^5-/.test(String(d.id))).length;
  const cli = fakeCli(root, [
    "已重开并追加两处。",
    "DO: amend 暗色主题按新的对比度重做",
    "TARGETS: #05",
    "STATUS: 全部",
    "WHY: #05 标题“设计稿：暗色主题”",
    "RERUN: yes",
    "DO: amend 暗色主题补一条加载态",
    "TARGETS: #05",
    "STATUS: 全部",
    "WHY: #05 标题“设计稿：暗色主题”",
    "RERUN: yes",
  ]);
  await say(root, cli, "已验收的暗色主题重做一遍并加上对比度和加载态。");

  const written = DirectService.of().listSupervisorDirectives(root);
  assert.equal(written.length, 2, "两处各写一条指令");
  assert.deepEqual(written.map((r) => r.target), ["5-1", "5-1"], "两处指令都指向原已结束派单");

  await runDirectives(root);

  const rows = DispatchReadsModel.of().readDispatches(root);
  const fresh = rows.filter((d) => /^5-\d+$/.test(String(d.id)) && d.id !== "5-1");
  assert.equal(fresh.length, 1, `同一消息两处追加应只开一张新派单，实际 ${fresh.length}`);
  assert.equal(rows.filter((d) => /^5-/.test(String(d.id))).length, before + 1, "5 号下只多一张派单");

  const direct = DirectivesModel.of().listDirectives(root);
  assert.equal(direct.length, 2, "两处各一条投递");
  assert.ok(direct.every((d) => String(d.target) === String(fresh[0].id)), "两处都投到同一张新派单");
  assert.equal(new Set(direct.map((d) => String(d.target))).size, 1, "不产生第二张新派单接收");
  assert.equal(eventsOf(root, "directive_reopen").length, 1, "只重开一次");
});

test("批量记录只投目标派单：同分片其他进行中派单无法领取", () => {
  const root = sandbox();
  DispatchWriteModel.of().appendDispatch(root, {
    id: "6-1",
    at: new Date().toISOString(),
    stage: "S0",
    shard: "ui",
    status: "open",
    action: "另一件 ui 任务",
    title: "另一件 ui 任务",
    lineage: "6-1",
  });
  DirectivesService.of().appendDirective(root, {
    text: "只给 #01 的追加",
    target: "1-1",
    shard: "ui",
    lineage: "1-1",
    lane: "ui",
    batchId: "M1",
    batchSeq: 1,
    consumed: false,
  });
  const other = DirectivesService.of().claimDirectives(root, {
    shard: "ui",
    dispatchId: "6-1",
    lineage: "6-1",
    lane: "ui",
  });
  assert.equal(other.length, 0, "同分片另一张进行中派单不得领到批量记录");
  const own = DirectivesService.of().claimDirectives(root, {
    shard: "ui",
    dispatchId: "1-1",
    lineage: "1-1",
    lane: "ui",
  });
  assert.equal(own.length, 1, "目标派单可领取自身的批量记录");
  assert.equal(String(own[0].target), "1-1");
});

test("批量记录缺 target 时视为损坏，不投递并记事件", () => {
  const root = sandbox();
  DirectivesService.of().appendDirective(root, {
    text: "没有目标单的批量内容",
    shard: "ui",
    batchId: "BROKEN",
    batchSeq: 1,
    consumed: false,
  });
  const taken = DirectivesService.of().claimDirectives(root, {
    shard: "ui",
    dispatchId: "1-1",
    lineage: "1-1",
    lane: "ui",
  });
  assert.equal(taken.length, 0, "损坏记录任何单都不领");
  assert.equal(eventsOf(root, "directive_corrupt").length, 1, "记一条损坏事件");
});

test("重跑：只看解析层判定，SCOPE 与正文措辞都不构成授权", () => {
  const why = "#05 标题“设计稿：暗色主题”";
  // 判定为“未要求重跑”：正文与 SCOPE 里写着“重跑”“再做一遍”也不重开。
  const scopeOnly = plan({
    text: "对比度提到 7:1，重跑一遍",
    targets: ["#05"],
    status: "全部",
    scope: "重跑所有暗色主题的单",
    why,
    wording: "把暗色主题那单再做一遍，对比度提到 7:1",
  });
  assert.equal(scopeOnly.ok, false, JSON.stringify(scopeOnly));
  assert.match(scopeOnly.reasons.join("；"), /已结束，追加不会执行/);

  // 判定为“要求重跑”：原话换成别的说法，同样重开。
  const userSaid = plan({
    text: "对比度提到 7:1",
    targets: ["#05"],
    status: "全部",
    why,
    rerun: true,
    wording: "暗色主题那个再开一轮，对比度提到 7:1",
  });
  assert.equal(userSaid.ok, true, JSON.stringify(userSaid));
  assert.equal(userSaid.targets[0].reopen, true);
});

test("状态推断：先看用户原话，再看范围改写", () => {
  const why = "#01 标题“设计稿：顶栏布局”；#04 标题“设计稿：空状态插图”";
  // 原话指向进行中，即便命中项里还混着已结束的，也只投进行中的那张。
  const live = plan({targets: ["#01", "#04"], why, wording: "后面那两张都补一下这条"});
  assert.equal(live.ok, false, "已结束那张按状态条件冲突列出，不静默跳过");
  assert.match(live.reasons.join("；"), /#04 已结束/);

  const settled = plan({
    targets: ["#05"],
    status: undefined,
    why: "#05 标题“设计稿：暗色主题”",
    wording: "之前做完那单补一句"
  });
  assert.equal(settled.ok, false, "已结束且未要求重跑，不投");
});

test("漏项检查：用户原话提及全部时仍需核对清单", () => {
  const p = plan({
    text: "全部补上这条",
    targets: ["#01"],
    why: "#01 标题“设计稿：顶栏布局”",
    wording: "后面两张全部补上这条",
  });
  assert.equal(p.ok, false, JSON.stringify(p));
  assert.match(p.reasons.join("；"), /覆盖全部，但清单遗漏了/);
});
