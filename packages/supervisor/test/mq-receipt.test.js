/**
 * 申报卡：类型标签、回执指向与左右方向。
 *
 * 守的故障：申报与回执被渲染成同一张卡，两次申报分不开；监工发给工作进程的纠正
 * 正文因无「已转告工作进程：」前缀而被误判为发给用户的话，排到左侧。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {MqModel} = require("../dist/model/dispatch/MqModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");
const {MessageStreamService} = require("../dist/service/board/message/MessageStreamService.js");

const {lib, close} = require("./web-lib.cjs");

const SHARD = "a";
const TID = "shard:a";
const DISPATCH = "204-1";
const WORKER = "204-P1";

let chatView;
let chatRows;
let fmt;

test.before(async () => {
  chatView = await lib("/src/lib/chatView.js");
  chatRows = await lib("/src/lib/chatRows.js");
  fmt = await lib("/src/lib/fmt.js");
});
test.after(close);

function root(dir = "mq-receipt") {
  const r = mkdtempSync(join(tmpdir(), `capitalist-${dir}-`));
  RootInitModel.of().createTaskRoot({target: "申报回执", policySpec: "minimal", root: r});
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
    action: "核对两处文案",
    status: "reported",
    lineage: DISPATCH,
  });
  return r;
}

// 一条申报与它的回执：申报正文只留前 400 字，与线上落盘一致。
function reportAndReceipt(r, {msgId = "204-W2S-1796834778597", kind = "question", decision = "nudge"} = {}) {
  // 回执按 `msg` 回查申报所属派单，申报必须先有 MQ 记录，与线上落盘一致。
  MqModel.of().appendMq(r, {
    id: msgId,
    from: WORKER,
    dispatch: DISPATCH,
    shard: SHARD,
    kind,
    severity: "warn",
    text: "判据③与现状冲突，请确认按增量口径验收。",
    needs: "decision",
  });
  LedgerModel.of().recordEvent(r, "mq_message", {
    id: msgId,
    from: WORKER,
    dispatch: DISPATCH,
    shard: SHARD,
    kind,
    severity: "warn",
    needs: "decision",
    text: "判据③与现状冲突，请确认按增量口径验收。",
  });
  LedgerModel.of().recordEvent(r, "mq_triage", {
    msg: msgId,
    from: WORKER,
    kind,
    decision,
    why: "两条 grep 均 0 命中",
    say: "判据③按增量口径验收",
    fallback: false,
  });
  return msgId;
}

test("申报卡带答复编号，尾标据此定位监工答复", () => {
  const r = root();
  const msgId = reportAndReceipt(r);
  const messages = MessageStreamService.of().messages(r, TID, SHARD, {limit: 400}).messages;
  const said = messages.find((m) => m.event === "mq_message");
  const receipt = messages.find((m) => m.event === "mq_triage");

  assert.ok(said && receipt, "申报与答复都应显示");
  assert.equal(said.id, msgId);
  assert.equal(said.receipt, receipt.id, "申报卡的答复编号必须指向那条答复");
  assert.equal(said.status, "done", "有答复的申报标为已答复");
  assert.equal(receipt.status, "", "答复卡的状态由正文表达，不重复事件名");
});

test("申报无论记录角色如何都归工作进程一侧", () => {
  const rows = (m) => chatRows.rowsOf(chatView.viewOf([m], {supervisor: false}), {});
  const said = {
    id: "204-W2S-1796834778597",
    role: "supervisor",
    kind: "verdict",
    event: "mq_message",
    mqkind: "question",
    status: "pending",
    text: "判据③与现状冲突",
  };
  const [row] = rows(said);
  assert.equal(row.c, "mqin", "申报是工作进程的来件，不因记录角色变成监工发件");
  assert.equal(chatRows.placementOf(row), "start", "申报靠左");
  assert.equal(chatRows.sideOfMsg(row), "worker");
});

test("左右按编号方向段：答复与发给工作进程的话靠右，发给用户的靠左", () => {
  const receipt = {
    id: "204-S2W-1796834794828",
    role: "supervisor",
    kind: "verdict",
    event: "mq_triage",
    status: "",
    text: "处理结论：已纠正方向",
  };
  const nudge = {
    id: "204-S2W-1796834794829",
    role: "supervisor",
    kind: "say",
    audience: "worker",
    delivery: "bad",
    status: "未投递，所属派单已终结",
    text: "判据③按增量口径验收",
  };
  const talk = {id: "S0-S2U-1796834794830", role: "supervisor", kind: "say", audience: "user", text: "给用户的话"};
  const user = {id: "204-U2S-1796834794831", role: "user", kind: "say", text: "重试一次"};

  const rows = chatRows.rowsOf(chatView.viewOf([receipt, nudge, talk, user], {supervisor: false}), {});
  const byId = new Map(rows.map((r) => [r.m.id, r]));

  assert.equal(byId.get(receipt.id).c, "supervisorcmd");
  assert.equal(chatRows.placementOf(byId.get(receipt.id)), "end", "答复是监工发给工作进程的，靠右");

  assert.equal(chatRows.placementOf(byId.get(nudge.id)), "end", "纠正未送达也仍是监工发给工作进程的话，靠右");
  assert.equal(chatRows.sideOfMsg(byId.get(nudge.id)), "capitalist", "缺方向段时按收件人兜底");

  assert.equal(chatRows.placementOf(byId.get(talk.id)), "start", "监工对用户说的话靠左");
  assert.equal(chatRows.placementOf(byId.get(user.id)), "end", "用户发言靠右");
});

test("申报抬头按类型分标签，未知类型原样显示", () => {
  assert.equal(fmt.mqKindLabel("question"), "询问");
  assert.equal(fmt.mqKindLabel("done"), "报告申报");
  assert.equal(fmt.mqKindLabel("authorize"), "授权申请");
  assert.equal(fmt.mqKindLabel("boss"), "boss", "未收录的类型不归入既有类别");
  for (const k of ["stuck", "risk", "quality", "progress"]) {
    assert.match(fmt.mqKindLabel(k), /^[\u4e00-\u9fa5]+$/, `${k} 应有中文标签`);
  }
});

test("进度通报按过程信息排：无引用复制，与相邻输出不并组", () => {
  const note = {
    id: "204-W2S-1796834790000",
    role: "worker",
    kind: "verdict",
    event: "mq_message",
    mqkind: "progress",
    status: "",
    text: "已读完入口文件，开始改文案。",
  };
  const output = {id: "204-proc-1796000000000-out-1", role: "worker", kind: "output", view: true, text: "先读文件"};
  const rows = chatRows.rowsOf(chatView.viewOf([output, note], {supervisor: false}), {});
  const said = rows.find((r) => r.m.event === "mq_message");

  assert.equal(said.c, "worker", "进度通报不使用申报卡");
  assert.equal(said.proc, true, "按过程信息渲染");
  assert.equal(said.quotable, false, "过程信息不提供引用");
  assert.equal(said.copyable, false, "过程信息不提供复制");
  assert.equal(said.grp, false, "不与相邻输出并组，行末时间才不会被省略");
  assert.equal(chatRows.placementOf(said), "start");
});

test("模板：申报抬头带类型，已答复可跳到答复消息", () => {
  const WEB = resolve(__dirname, "..", "web/src");
  const tpl = readFileSync(resolve(WEB, "components/chat-pane/message-stream/template.html"), "utf8");
  assert.match(tpl, /mqTitle\(v\.m\)/, "申报气泡按事件取抬头");
  assert.match(tpl, /jumpTo\(v\.m\.receipt\)/, "已答复的尾标要能跳到答复消息");
});
