/**
 * 静默的进程调度事件不进看板动态流。
 *
 * 转用户挂起后的恢复沿用同一 ai_session，退出/停止/唤醒/启动都属于内部状态迁移：
 * 事件仍完整落在 ledger 供审计与回放，但消息流水（buildFeed / buildSnapshot.feed）须过滤 silent，
 * 使用户无需感知“进程退出又被重新拉起”的过程。非静默的手动启动、显式唤醒仍正常显示。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, rmSync, readFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {MessageSnapshotService} = require("../dist/service/board/message/MessageSnapshotService.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {LedgerModel} = require("../dist/model/record/LedgerModel.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-silent-feed-"));
  RootInitModel.of().createTaskRoot({target: "静默流水", policySpec: "minimal", root});
  return root;
}

function seedEvents(root) {
  // 静默启动：guard/ask 裁决后沿用原会话的自动拉起，须从动态流中过滤。
  LedgerModel.of().recordEvent(root, "worker_start", {
    worker: "W-silent-start",
    dispatch: "D-silent-start",
    pid: 1,
    silent: true,
    resume_reason: "guard_release",
  });
  // 非静默启动：用户手动启动的新进程，照常显示。
  LedgerModel.of().recordEvent(root, "worker_start", {
    worker: "W-manual-start",
    dispatch: "D-manual-start",
    pid: 2,
  });
  // 静默唤醒：权限/提问裁决后本派单的内部唤醒，不写入调度卡片（此处直接构造事件以验证投影口径）。
  LedgerModel.of().recordEvent(root, "dispatch_wake", {
    dispatch: "D-silent-wake",
    from: "open",
    to: "open",
    by: "supervisor",
    silent: true,
  });
  // 显式唤醒：用户手动恢复，保留在动态流中。
  LedgerModel.of().recordEvent(root, "dispatch_wake", {
    dispatch: "D-manual-wake",
    from: "open",
    to: "open",
    by: "user",
  });
}

test("buildFeed 过滤 silent 调度事件，保留普通启动与显式唤醒", () => {
  const root = sandbox();
  try {
    seedEvents(root);
    const feed = MessageSnapshotService.of().buildFeed(root, 40);
    const names = feed.map((e) => String(e.event));
    const text = feed.map((e) => String(e.text ?? "")).join("\n");

    assert.equal(names.filter((n) => n === "worker_start").length, 1, "两条启动只保留非静默那条");
    assert.equal(names.filter((n) => n === "dispatch_wake").length, 1, "两条唤醒只保留显式那条");
    assert.ok(text.includes("D-manual-start"), "非静默启动的派单应展示");
    assert.ok(text.includes("D-manual-wake"), "显式唤醒的派单应展示");
    assert.ok(!text.includes("D-silent-start"), "静默启动不得出现在动态流文案");
    assert.ok(!text.includes("D-silent-wake"), "静默唤醒不得出现在动态流文案");
    assert.ok(!text.includes("guard_release"), "静默恢复原因不得出现在动态流文案中");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("buildSnapshot.feed 与 buildFeed 同一静默口径", () => {
  const root = sandbox();
  try {
    seedEvents(root);
    const feed = MessageSnapshotService.of().buildSnapshot(root).feed;
    const names = feed.map((e) => String(e.event));
    const text = feed.map((e) => String(e.text ?? "")).join("\n");

    assert.equal(names.filter((n) => n === "worker_start").length, 1);
    assert.equal(names.filter((n) => n === "dispatch_wake").length, 1);
    assert.ok(!text.includes("D-silent-start") && !text.includes("D-silent-wake"));
    assert.ok(text.includes("D-manual-start") && text.includes("D-manual-wake"));
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("静默只发生在投影层：原始事件仍完整落 ledger 供审计", () => {
  const root = sandbox();
  try {
    seedEvents(root);
    const raw = readFileSync(join(root, ".capitalist", "ledger", "events.jsonl"), "utf8");
    assert.ok(raw.includes("D-silent-start"), "静默启动记录不能被删除");
    assert.ok(raw.includes("D-silent-wake"), "静默唤醒记录不能被删除");
    assert.ok(raw.includes('"silent":true'), "silent 标记需保留在原始事件上");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
