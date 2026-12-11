/**
 * 登录态不可用的识别与结束。
 *
 * 覆盖 worker 日志识别、give_up 落盘且不进入重试裁决、额度文案仍沿用原有重试路径。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {__testing} = require("../dist/service/loop/LoopTestHooks.js");
const {AUTH_REQUIRED_TEXT, QUOTA_EXHAUSTED_TEXT, FaultService} = require("../dist/service/channel/FaultService.js");
const {JsonFileUtils} = require("../dist/kernel/util/JsonFileUtils.js");

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-authblocked-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  mkdirSync(join(root, ".capitalist", "workers"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "runtime"), {recursive: true});
  mkdirSync(join(root, ".capitalist", "ledger"), {recursive: true});
  mkdirSync(join(root, ".capitalist", ".root"), {recursive: true});
  return root;
}

function seedDispatch(root, row) {
  writeFileSync(
    join(root, ".capitalist", "inbox", "dispatch.jsonl"),
    `${JSON.stringify({status: "claimed", stage: "S0", ...row})}\n`,
  );
}

function readDispatch(root) {
  const text = readFileSync(join(root, ".capitalist", "inbox", "dispatch.jsonl"), "utf8").trim();
  return JSON.parse(text.split("\n")[0]);
}

function eventsOf(root, name) {
  const path = join(root, ".capitalist", "ledger", "events.jsonl");
  let rows = [];
  try {
    rows = JsonFileUtils.of().readJsonl(path);
  } catch {
    return [];
  }
  return rows.filter((e) => String(e.event ?? e.kind) === name);
}

test("登录态文案命中识别，额度文案不误判", () => {
  assert.equal(FaultService.of().judgeFault("diag", "Authentication required. Please use /login command"), "auth");
  assert.equal(FaultService.of().judgeFault("diag", "未登录"), "auth");
  assert.equal(FaultService.of().judgeFault("diag", "额度已耗尽"), "quota", "额度与登录态分开识别");
});

test("worker 日志含登录态文案时给出结论，不含时仍按退出码描述", () => {
  const root = scratch();
  mkdirSync(join(root, ".capitalist", "workers", "1"), {recursive: true});
  writeFileSync(
    join(root, ".capitalist", "workers", "1", "output.log"),
    [
      "[launch] host=codebuddy dispatch=D-1",
      '{"type":"assistant","message":{"content":[{"text":"Authentication required. Please use /login command to sign in to your account"}]}}',
      '{"type":"result","subtype":"error_during_execution","is_error":true}',
    ].join("\n"),
  );
  assert.equal(__testing.workerExitReason(root, "1", 0), AUTH_REQUIRED_TEXT);

  mkdirSync(join(root, ".capitalist", "workers", "2"), {recursive: true});
  writeFileSync(join(root, ".capitalist", "workers", "2", "output.log"), "[launch] host=codebuddy\n正常结束");
  assert.equal(__testing.workerExitReason(root, "2", 0), "worker 进程退出（code 0）");
});

test("登录态不可用写 give_up，不写 pending 重试", () => {
  const root = scratch();
  seedDispatch(root, {id: "D-1", shard: ""});

  const lines = [];
  const ok = __testing.failDispatchAndJudge(root, readDispatch(root), AUTH_REQUIRED_TEXT, (s) =>
    lines.push(s),
  );

  assert.equal(ok, true);
  const after = readDispatch(root);
  assert.equal(after.status, "failed");
  assert.equal(after.retry_verdict, "give_up", "登录态不可用不进重试裁决");
  assert.equal(after.retry_why, AUTH_REQUIRED_TEXT);
  assert.ok(
    lines.some((s) => s.includes("不重派")),
    `输出应说明不重派：${lines.join(" / ")}`,
  );

  /* 未进入重试裁决的表现：没有产生 pending，也没有裁决请求落盘。 */
  const files = readdirSync(join(root, ".capitalist")).join(",");
  assert.ok(!files.includes("verdict"), `不应产生裁决文件：${files}`);

  /*
   * 结论须以消息形式写入会话末尾：用户在工作进程页面上只能看到消息，
   * 判定与理由若不写入事件，用户便无法得知该派单停止的原因。
   */
  const blocked = eventsOf(root, "dispatch_auth_blocked");
  assert.strictEqual(blocked.length, 1, "登录态不可用落一条事件");
  assert.strictEqual(blocked[0].reason, AUTH_REQUIRED_TEXT, "事件带原因，供消息正文使用");
});

test("额度耗尽仍沿用原有重试路径，不被登录态分支截断", () => {
  const root = scratch();
  seedDispatch(root, {id: "D-2", shard: ""});

  __testing.failDispatchAndJudge(root, readDispatch(root), QUOTA_EXHAUSTED_TEXT, () => {
  });

  const after = readDispatch(root);
  assert.equal(after.status, "failed");
  assert.equal(after.retry_verdict, "pending", "额度文案交裁决层处理");
});
