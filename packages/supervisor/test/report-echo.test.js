/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 回报去重、申报抬头与未送达插话的措辞。
 *
 * 守的故障：`MqService.recordMqMessage` 落盘时把申报正文截到 400 字，而 `reportEchoed`
 * 只判「申报以回报为前缀」这一个方向。回报正文归一后超过 400 字时，截断侧才是前缀，
 * 判据必然落空，同一份报告以「回报」和「回执」两条上屏；被判未送达的插话还写着
 * 「已转告工作进程」，读者以为工作进程收到了答复。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, writeFileSync, mkdirSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DirectivesModel} = require("../dist/model/dispatch/DirectivesModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {MessageStreamService} = require("../dist/service/board/message/MessageStreamService.js");

const SHARD = "a";
const TID = "shard:a";
const DISPATCH = "204-1";
const WORKER = "204-P1";

// 同一段正文：回报事件记全文，MQ 记录只留前 400 字，与线上落盘一致。
const NOTE =
  "按派单把两处注释改为书面语：ClearByBucketService.ts:41 幽灵节点→空节点；TreeRestructureRules.ts:620 其实已完成→名义上已完成。" +
  "判据①grep 幽灵节点 0 命中；判据②grep 其实已完成 0 命中；".repeat(12);

function root(dir = "report-echo") {
  const r = mkdtempSync(join(tmpdir(), `capitalist-${dir}-`));
  RootInitModel.of().createTaskRoot({target: "回报去重", policySpec: "minimal", root: r});
  for (const d of [
    "runtime", "ledger", "model", "board", "config", "meta", "workers",
    "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root",
  ]) {
    mkdirSync(join(r, ".capitalist", d), {recursive: true});
  }
  DispatchWriteModel.of().appendDispatch(r, {
    id: DISPATCH,
    at: new Date(Date.now() - 600_000).toISOString(),
    stage: "S0",
    shard: SHARD,
    action: "改两处注释",
    status: "reported",
    lineage: DISPATCH,
  });
  return r;
}

// 一条回报的全部记录：派单回报事件 + 同正文的 MQ 消息（正文按落盘规则截断）。
function reportRecords(r, note, mqKind = "done") {
  LedgerModel.of().recordEvent(r, "dispatch_reported", {
    dispatch: DISPATCH,
    shard: SHARD,
    worker: WORKER,
    note,
  });
  LedgerModel.of().recordEvent(r, "mq_message", {
    id: "204-W2S-1796834788086",
    from: WORKER,
    dispatch: DISPATCH,
    shard: SHARD,
    kind: mqKind,
    severity: "warn",
    needs: "none",
    text: note.slice(0, 400),
    evidence: "",
  });
}

const ofEvent = (messages, event) => messages.filter((m) => m.event === event);

/*
 * 带申报编号的回报：上报时先入队拿到消息号，台账中的 `dispatch_reported` 携带该编号。
 * 投影按身份对账，不比对正文。
 */
test("回报带申报编号：正文与申报不同也按身份去重", () => {
  const r = root("echo-id");
  LedgerModel.of().recordEvent(r, "dispatch_reported", {
    dispatch: DISPATCH,
    shard: SHARD,
    worker: WORKER,
    note: "只写结论：两处注释已改，判据满足。",
    msg: "204-W2S-1796834788086",
  });
  LedgerModel.of().recordEvent(r, "mq_message", {
    id: "204-W2S-1796834788086",
    from: WORKER,
    dispatch: DISPATCH,
    shard: SHARD,
    kind: "done",
    severity: "warn",
    needs: "none",
    text: "申报正文另行组织：逐条列出判据、证据与核对命令。",
    evidence: "",
  });
  const messages = MessageStreamService.of().messages(r, TID, SHARD, {limit: 400}).messages;
  assert.equal(ofEvent(messages, "dispatch_reported").length, 0, "编号命中即丢弃，正文不同不算两份记录");
  assert.equal(ofEvent(messages, "mq_message").length, 1);
});

test("回报带申报编号但申报缺失：照常显示，归工作进程一侧", () => {
  const r = root("echo-missing");
  LedgerModel.of().recordEvent(r, "dispatch_reported", {
    dispatch: DISPATCH,
    shard: SHARD,
    worker: WORKER,
    note: "队列没写成，只有台账这一条：两处注释已改，grep 0 命中。",
    msg: "204-W2S-1796834788087",
  });
  const rep = ofEvent(MessageStreamService.of().messages(r, TID, SHARD, {limit: 400}).messages, "dispatch_reported");
  assert.equal(rep.length, 1, "没有申报卡时回报必须留一条，否则这份报告在界面上消失");
  assert.equal(rep[0].role, "worker", "回报是工作进程写的，不归监工");
});

test("回报正文超过 400 字（无编号的历史记录）：只留答复一条，回报事件不重复显示", () => {
  const r = root("echo-long");
  reportRecords(r, NOTE);
  const messages = MessageStreamService.of().messages(r, TID, SHARD, {limit: 400}).messages;

  assert.equal(ofEvent(messages, "dispatch_reported").length, 0, "回报事件被答复覆盖，不再单独成条");
  const echoes = ofEvent(messages, "mq_message");
  assert.equal(echoes.length, 1, "答复只显示一条");
  assert.match(String(echoes[0].text), /按派单把两处注释改为书面语/);
});

test("回报正文短于 400 字：去重结论不变", () => {
  const r = root("echo-short");
  reportRecords(r, "两处注释已改为书面语，grep 均 0 命中，numstat 各 1 增 1 删。");
  const messages = MessageStreamService.of().messages(r, TID, SHARD, {limit: 400}).messages;
  assert.equal(ofEvent(messages, "dispatch_reported").length, 0, "短回报同样只留答复");
  assert.equal(ofEvent(messages, "mq_message").length, 1);
});

test("申报抬头按类型分：提问记 question，回报记 done", () => {
  const r = root("mq-kind");
  reportRecords(r, "判据③与现状冲突，请确认验收口径。", "question");
  const messages = MessageStreamService.of().messages(r, TID, SHARD, {limit: 400}).messages;
  const hit = ofEvent(messages, "mq_message")[0];
  assert.equal(hit.mqkind, "question", "界面据此把提问显示为「申报」而不是「监工答复」");
  assert.match(String(hit.id), /-W2S-/, "申报编号仍是工作进程发出的 W2S");
});

test("未送达的插话不再声称已转告工作进程", () => {
  const r = root("say-bad");
  const at = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(
    DirectivesModel.of().directPath(r),
    [
      JSON.stringify({
        id: "204-S2W-1796834794829",
        at,
        type: "direct",
        text: "判据③按增量口径验收",
        shard: SHARD,
        target: DISPATCH,
        via: "capitalist",
        audience: "worker",
        consumed: true,
        consumed_via: "dropped",
      }),
      JSON.stringify({
        id: "204-S2W-1796834794830",
        at,
        type: "direct",
        text: "先按增量口径核对",
        shard: SHARD,
        target: DISPATCH,
        via: "capitalist",
        audience: "worker",
        consumed: true,
        consumed_via: "hook",
      }),
    ].join("\n") + "\n",
  );
  const says = MessageStreamService.of()
    .messages(r, TID, SHARD, {limit: 400})
    .messages.filter((m) => m.role === "supervisor" && m.kind === "say");
  const byText = new Map(says.map((m) => [String(m.text), m]));
  const bad = says.find((m) => m.delivery === "bad");
  assert.ok(bad, "未投递的插话要显示");
  assert.equal(String(bad.text), "判据③按增量口径验收", "未送达时按原文显示，不加转告口吻");
  const ok = byText.get("已转告工作进程：先按增量口径核对");
  assert.ok(ok, "真送达的记录保持转告口吻");
  assert.equal(ok.delivery, "ok");
});

// 只记一条申报，不带回报事件：单独验证归属与受理状态。
function mqOnly(r, id, kind, extra = {}) {
  LedgerModel.of().recordEvent(r, "mq_message", {
    id,
    from: WORKER,
    dispatch: DISPATCH,
    shard: SHARD,
    kind,
    severity: "info",
    needs: "none",
    text: "进度：已改到第三处。",
    evidence: "",
    ...extra,
  });
}

const mqOf = (r) =>
  MessageStreamService.of()
    .messages(r, TID, SHARD, {limit: 400})
    .messages.filter((m) => m.event === "mq_message")[0];

test("申报按来件归位：方向 W2S 归工作进程侧，尾标只答监工是否回话", () => {
  const progress = root("mq-progress");
  mqOnly(progress, "204-W2S-1796834605230", "progress");
  const p = mqOf(progress);
  assert.equal(p.role, "worker", "申报由工作进程发出，不按监工的话排");
  assert.equal(p.status, "", "进度类不进判定，不挂待办");

  const waiting = root("mq-wait");
  mqOnly(waiting, "204-W2S-1796834644405", "question");
  assert.equal(mqOf(waiting).status, "pending", "需要结论的申报在等监工答复");

  const done = root("mq-done");
  mqOnly(done, "204-W2S-1796834788086", "question");
  LedgerModel.of().recordEvent(done, "mq_triage", {
    msg: "204-W2S-1796834788086",
    from: WORKER,
    kind: "question",
    decision: "nudge",
    why: "方向不符",
    say: "",
    fallback: false,
    error: "",
    had_evidence: false,
    workspace_lines: 0,
  });
  assert.equal(mqOf(done).status, "done", "有受理结论即为已答复");

  const receipt = root("mq-receipt");
  mqOnly(receipt, "204-W2S-1796834788086", "done");
  assert.equal(mqOf(receipt).status, "pending", "完成申报在监工答复前同样等待答复");
  MessageStreamService.of().clearCache();
  LedgerModel.of().recordEvent(receipt, "mq_triage", {
    msg: "204-W2S-1796834788086",
    from: WORKER,
    kind: "done",
    decision: "accept",
    why: "报告通过",
    say: "",
    fallback: false,
    error: "",
    had_evidence: false,
    workspace_lines: 0,
  });
  assert.equal(mqOf(receipt).status, "done", "监工作出答复，完成申报同样标为已答复");
});

test("气泡抬头：申报写「工作进程：类型」，答复申报写「监工：答复申报」", () => {
  const WEB = resolve(__dirname, "..", "web/src");
  const tpl = readFileSync(resolve(WEB, "components/chat-pane/message-stream/template.html"), "utf8");
  const src = readFileSync(resolve(WEB, "components/chat-pane/message-stream/index.vue"), "utf8");
  assert.match(tpl, /mqTitle\(v\.m\)/, "申报气泡按事件取抬头");
  assert.ok(!/mq_message[\s\S]{0,40}监工回执：/.test(tpl), "提问不能显示成监工回执");
  assert.ok(!/done"[^\n]{0,30}\u56de\u6267/.test(src), "完成申报不另立「回执」抬头");
  assert.match(tpl, /mq_triage[\s\S]{0,60}监工：答复申报/, "答复申报由 mq_triage 取抬头");
});
