/**
 * 撤回的两种落点与两条门槛。
 *
 * 一条派单类指令要么还在队列里（监工尚未读取），要么已经建了单：前者结案不再执行，
 * 后者作废建出的派单。门槛两条：只撤派单（暂停、恢复这类控制指令不在其列），
 * 派单收尾之后不再可撤。用例同时固定“记录不删、只加标记”。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {DispatchReadsModel} = require("../dist/model/record/DispatchReadsModel.js");
const {DispatchWriteModel} = require("../dist/model/dispatch/DispatchWriteModel.js");
const {DirectService} = require("../dist/service/channel/DirectService.js");
const {CommandRouterService} = require("../dist/service/board/command/CommandRouterService.js");
const {RevokedMessageService} = require("../dist/service/board/message/RevokedMessageService.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-revoke-"));
  RootInitModel.of().createTaskRoot({target: "撤回测试", policySpec: "minimal", root});
  return root;
}

function directiveOf(root) {
  return DirectService.of().appendSupervisorDirective(root, {
    text: "派单：写一份清单",
    action: "dispatch",
    arg: "写一份清单",
    via: "user",
  }).rec;
}

// 一张派单：`status` 直接写成终态即模拟“做完或取消过”。
function dispatchOf(root, id, status) {
  DispatchWriteModel.of().appendDispatch(root, {at: new Date().toISOString(), stage: "S0", action: "做事", status, id});
}

// 控制类指令：暂停这类动作执行即生效，没有可作废的单。
function pauseDirectiveOf(root, msgId) {
  return DirectService.of().appendSupervisorDirective(root, {
    text: "暂停",
    action: "pause",
    via: "user",
    msg_id: msgId,
  }).rec;
}

function rowsOf(root, id) {
  return DirectService.of().listSupervisorDirectives(root).filter((r) => r.id === id || r.msg_id === id);
}

test("revoke：未派单的指令直接结案，不再被循环执行", () => {
  const root = sandbox();
  const rec = directiveOf(root);

  const res = CommandRouterService.of().runCommand(root, {action: "revoke", id: rec.id});
  assert.equal(res.ok, true, String(res.detail || res.error || ""));
  assert.equal(res.detail, "已撤回：这条指令还没有派单");

  const row = rowsOf(root, rec.id)[0];
  assert.equal(row.consumed, true, "撤回即结案，循环不会再次读取");
  assert.ok(row.revoked_at, "撤回时刻要落盘");
  assert.equal(row.revoked_by, "user");
  assert.equal(row.result.reason, "用户撤回");
  assert.equal(row.text, "派单：写一份清单", "原文保留，不因撤回而删除");
  assert.equal(DispatchReadsModel.of().readDispatches(root).length, 0, "未派单时不应新建派单");
});

test("revoke：已建的派单作废，理由写用户撤回", () => {
  const root = sandbox();
  const rec = directiveOf(root);
  // 模拟监工已执行：结果里带建好的单，指令标记已消费。
  DirectService.of().markSupervisorDirective(root, rec.id, {
    ok: true,
    reason: "",
    detail: "已插入队列优先执行 #01-1：写一份清单｜本轮拉起进程",
    dispatch: "1-1",
  });
  dispatchOf(root, "1-1", "open");

  const res = CommandRouterService.of().runCommand(root, {action: "revoke", id: rec.id});
  assert.equal(res.ok, true, String(res.detail || res.error || ""));
  assert.match(res.detail, /已撤回：派单/, res.detail);

  const d = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === "1-1");
  assert.equal(d.status, "canceled", "撤回后该派单必须是终态，不能再被调度");
  assert.equal(d.by, "user", "撤回属于用户取消");
  assert.equal(d.note, "用户撤回", "理由写进记录，便于回查");

  assert.ok(rowsOf(root, rec.id)[0].revoked_at);
});

test("revoke：控制类指令不可撤回", () => {
  const root = sandbox();
  const msgId = "S0-U2S-1796475900100";
  pauseDirectiveOf(root, msgId);

  assert.throws(
    () => CommandRouterService.of().runCommand(root, {action: "revoke", id: msgId}),
    (e) => e.code === "rule_rejected" && /只有派单可以撤回/.test(e.message),
  );
  const row = rowsOf(root, msgId)[0];
  assert.equal(row.revoked_at, undefined, "拒绝时不落撤回标记");
  assert.notEqual(row.consumed, true, "拒绝时不动指令状态");
});

test("revoke：没有指令的消息不可撤回", () => {
  const root = sandbox();
  // 消息刚发出、对话轮次仍在执行：此刻没有任何指令，也就没有可撤回的对象。
  assert.throws(
    () => CommandRouterService.of().runCommand(root, {action: "revoke", id: "S0-U2S-1796475900000"}),
    (e) => e.code === "rule_rejected",
  );
  assert.deepEqual(rowsOf(root, "S0-U2S-1796475900000"), [], "拒绝时不留记录");
});

test("revoke：派单收尾之后不可撤回", () => {
  const root = sandbox();
  const rec = directiveOf(root);
  DirectService.of().markSupervisorDirective(root, rec.id, {ok: true, reason: "", detail: "", dispatch: "1-2"});
  dispatchOf(root, "1-2", "done");

  assert.throws(
    () => CommandRouterService.of().runCommand(root, {action: "revoke", id: rec.id}),
    (e) => e.code === "conflict",
  );
  const d = DispatchReadsModel.of().readDispatches(root).find((x) => String(x.id) === "1-2");
  assert.equal(d.status, "done", "拒绝撤回不能改派单状态");
  assert.equal(rowsOf(root, rec.id)[0].revoked_at, undefined, "拒绝时指令也不落撤回标记");
});

test("revoke：入口只给派单类消息，派单收尾后一并移除", () => {
  const root = sandbox();
  const pending = directiveOf(root);
  const live = DirectService.of().appendSupervisorDirective(root, {
    text: "派单：再写一份", action: "dispatch", arg: "再写一份", via: "capitalist", msg_id: "S0-U2S-1796475900200",
  }).rec;
  DirectService.of().markSupervisorDirective(root, live.id, {ok: true, reason: "", detail: "", dispatch: "1-3"});
  dispatchOf(root, "1-3", "claimed");
  pauseDirectiveOf(root, "S0-U2S-1796475900300");

  const msgs = [
    {id: pending.id, role: "user", text: "派单：写一份清单"},
    {id: "S0-U2S-1796475900200", role: "user", text: "派单：再写一份", dispatched: true},
    {id: "S0-U2S-1796475900300", role: "user", text: "暂停"},
    {id: "S0-U2S-1796475900400", role: "user", text: "你哪个字没听懂"},
    {id: "S0-S2U-1796475900500", role: "supervisor", text: "我在等其余派单结束"},
  ];
  RevokedMessageService.of().apply(root, msgs, DirectService.of().listSupervisorDirectives(root), DispatchReadsModel.of().readDispatches(root));
  assert.equal(msgs[0].revocable, true, "尚未执行的派单指令可撤回");
  assert.equal(msgs[1].revocable, true, "执行中的派单可撤回");
  assert.equal(msgs[2].revocable, undefined, "暂停这类控制指令不提供撤回");
  assert.equal(msgs[3].revocable, undefined, "纯对话没有可撤回的派单");
  assert.equal(msgs[4].revocable, undefined, "监工自己的话不可撤回");

  // 派单完成：入口关闭，只剩“已派单”的事实。
  DispatchWriteModel.of().settle(root, "1-3", "done", {note: "做完了", by: "user"});
  const settled = [{id: "S0-U2S-1796475900200", role: "user", text: "派单：再写一份"}];
  RevokedMessageService.of().apply(
    root, settled, DirectService.of().listSupervisorDirectives(root), DispatchReadsModel.of().readDispatches(root),
  );
  assert.equal(settled[0].revocable, undefined, "派单收尾后不再提供入口");
});

test("revoke：撤回后同一条消息的后续指令落盘即结案", () => {
  const root = sandbox();
  const msgId = "S0-U2S-1796475900000";
  const first = DirectService.of().appendSupervisorDirective(root, {
    text: "派单：第一张", action: "dispatch", arg: "第一张", via: "capitalist", msg_id: msgId,
  }).rec;
  const res = CommandRouterService.of().runCommand(root, {action: "revoke", id: msgId});
  assert.equal(res.ok, true, String(res.detail || res.error || ""));

  // 撤回之后才落盘的同一批指令：墓碑命中，直接结案。
  const late = DirectService.of().appendSupervisorDirective(root, {
    text: "派单：后到的说明", action: "dispatch", arg: "后到的说明", via: "capitalist", msg_id: msgId,
  }).rec;
  const row = DirectService.of().listSupervisorDirectives(root).find((r) => r.id === late.id);
  assert.equal(row.consumed, true, "墓碑命中：指令落盘即结案");
  assert.ok(row.revoked_at);
  assert.equal(row.result.reason, "用户撤回");
  assert.equal(DispatchReadsModel.of().readDispatches(root).length, 0, "不应新建派单");
  assert.ok(rowsOf(root, msgId).some((r) => r.id === first.id && r.revoked_at));
});

test("revoke：撤回是终态，气泡尾标改为已撤回且不再提供入口", () => {
  const root = sandbox();
  const rec = directiveOf(root);
  const dispatches = DispatchReadsModel.of().readDispatches(root);
  const before = [{id: rec.id, role: "user", text: "派单：写一份清单"}];
  RevokedMessageService.of().apply(root, before, DirectService.of().listSupervisorDirectives(root), dispatches);
  assert.equal(before[0].revocable, true);

  CommandRouterService.of().runCommand(root, {action: "revoke", id: rec.id});
  const after = [{id: rec.id, role: "user", text: "派单：写一份清单"}];
  RevokedMessageService.of().apply(root, after, DirectService.of().listSupervisorDirectives(root), dispatches);
  assert.equal(after[0].revoked, true, "撤回后气泡尾标改为已撤回");
  assert.equal(after[0].status, "revoked");
  assert.equal(after[0].revocable, undefined, "终态不再提供入口");
});
