/**
 * 重载违规检测的单测：守卫新鲜度与变更登记、工作进程严重异常筛选。
 *
 * 两块都只回答“有没有偏离”，因此用例只钉判定与去重规则，不钉文案排版。
 * 首次登记不计入变更：否则每个新任务根第一次比对都会报一次“守卫变了”。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync, mkdtempSync, utimesSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");
const {ClockUtils} = require("../dist/kernel/util/ClockUtils.js");

const PKG = resolve(__dirname, "..");
const {ReloadGuardService} = require("../dist/service/context/ReloadGuardService.js");
const {ReloadPathsModel} = require("../dist/model/context/ReloadPathsModel.js");

/** 创建一个带守卫文件的最小任务根。 */
function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-reload-guard-"));
  const capitalist = join(root, ".capitalist");
  for (const d of ["runtime", "ledger", "reload"]) mkdirSync(join(capitalist, d), {recursive: true});
  const policyPath = join(root, "demo.policy.json");
  writeFileSync(policyPath, JSON.stringify({name: "demo", domain: "test", context: "禁止 git 写"}, null, 2), "utf8");
  writeFileSync(
    join(capitalist, "runtime", "state.json"),
    JSON.stringify({version: 2, target: "演示", policy: "demo", policy_path: policyPath}),
    "utf8",
  );
  return {root, policyPath, capitalist};
}

test("T8 守卫变更：首次登记不算变更，mtime 变了才报 from / to / gap_hours", () => {
  const {root, policyPath} = makeRoot();

  assert.equal(ReloadGuardService.of().notePolicyChange(root), null, "首次见到只登记，不算变更");
  assert.ok(ReloadPathsModel.of().policySeenPath(root).endsWith("policy-seen.json"), "登记落盘在 policy-seen.json");
  assert.equal(ReloadGuardService.of().notePolicyChange(root), null, "内容未变不重复报");

  const later = new Date(Date.now() + 3_600_000);
  utimesSync(policyPath, later, later);
  const change = ReloadGuardService.of().notePolicyChange(root);

  assert.ok(change, "mtime 变化后报出变更");
  assert.ok(change.from, "带变更前的 mtime");
  assert.notEqual(change.from, change.to, "from / to 是两份不同的 mtime");
  assert.equal(typeof change.gap_hours, "number", "带距上次见到的间隔小时数");
});

test("T8 守卫变更：无法读取守卫路径时返回空值而不抛错", () => {
  const {root, capitalist} = makeRoot();
  writeFileSync(join(capitalist, "runtime", "state.json"), JSON.stringify({version: 2, target: "演示"}), "utf8");
  assert.equal(ReloadGuardService.of().notePolicyChange(root), null, "没有守卫路径 -> 不登记、不抛错");
});

test("T9 严重异常筛选：只留白名单事件，同名同说明去重，repeat 标次数，按时间正序", () => {
  const {root, capitalist} = makeRoot();
  const events = [
    {at: "2026-01-01T10:00:00.000Z", event: "heartbeat", pid: 1},
    {at: "2026-01-01T10:01:00.000Z", event: "dispatch_failed", dispatch: "D-1", text: "超时"},
    {at: "2026-01-01T10:02:00.000Z", event: "dispatch_failed", dispatch: "D-1", text: "超时"},
    {at: "2026-01-01T10:03:00.000Z", event: "policy_refused", text: "写 git", repeat: 3},
    {at: "2026-01-01T10:04:00.000Z", event: "supervisor_tick", n: 1},
  ];
  writeFileSync(join(capitalist, "ledger", "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

  const lines = ReloadGuardService.of().severeSupervisorEventLines(root);

  assert.equal(lines.length, 2, "心跳与调度节拍不计入；重复的失败只留最近一条");
  /* 钟点按本机时区显示：期望值随测试机时区算，不写死 UTC 钟点。 */
  const mmddhhmm = (iso) => ClockUtils.dateTimeOf(iso).slice(5, 16);
  assert.ok(lines[0].includes(mmddhhmm("2026-01-01T10:02:00.000Z")) && lines[0].includes("任务失败"), "同名同说明只留最近一条");
  assert.ok(lines[1].includes(mmddhhmm("2026-01-01T10:03:00.000Z")) && lines[1].includes("守卫被拒"), "按时间正序排列");
  assert.ok(lines[1].includes("×3"), "节流写入的累计次数标注出来");
});

test("T10 失败感知进对话上下文：hold / orphan / reaped / 根因诊断四类都进严重段，诊断行带根因字段", () => {
  const {root, capitalist} = makeRoot();
  const events = [
    {at: "2026-01-02T09:00:00.000Z", event: "retry_held", dispatch: "D-1", why: "依赖未完成"},
    {at: "2026-01-02T09:01:00.000Z", event: "dispatch_orphan", dispatch: "D-2", text: "进程已退出但派单仍在领用"},
    {at: "2026-01-02T09:02:00.000Z", event: "dispatch_reaped", dispatch: "D-3", reason: "工作进程没有输出就退出"},
    {
      at: "2026-01-02T09:03:00.000Z",
      event: "dispatch_cascade_diagnosed",
      dispatch: "D-4",
      cause: "proxy",
      fixable: true,
      summary: "代理或网络中断：等网络恢复后重新执行",
      evidence: "ECONNRESET",
    },
  ];
  writeFileSync(join(capitalist, "ledger", "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

  const lines = ReloadGuardService.of().severeSupervisorEventLines(root);

  assert.equal(lines.length, 4, "四类失败事件都进严重段");
  assert.ok(lines[0].includes("暂不重派") && lines[0].includes("依赖未完成"), "hold 带原因");
  assert.ok(lines[1].includes("判定失败重派"), "orphan 进严重段");
  assert.ok(lines[2].includes("回收进程") && lines[2].includes("没有输出就退出"), "无产出收尾带现象");
  /* 诊断事件只有 cause / summary / evidence，不使用常见的 text / reason；根因字段必须被读取。 */
  assert.ok(lines[3].includes("级联失败原因"), "诊断事件用中文名");
  assert.ok(lines[3].includes("proxy"), "带根因分类");
  assert.ok(lines[3].includes("网络中断"), "带可展示结论，不只显示事件名");
});
