/**
 * 建根确认与 `.capitalist` 写盘顺序。
 *
 * 回归问题：无根目录执行 `capitalist supervise` 时，启动序列先跑 auth 诊断写出
 * `.capitalist/config/auth-diag.json`，之后才在启动段询问是否建根；用户在 y/N 处回答 n
 * （或非交互环境被拒绝）后，`.capitalist` 目录已经残留。确认闸必须先于一切根目录写盘。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, existsSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");
const {spawnSync} = require("node:child_process");

const PKG = resolve(__dirname, "..");
const CLI = join(PKG, "dist", "api", "cli", "CliEntry.js");

function runSupervise(root) {
  return spawnSync(process.execPath, [CLI, "supervise", "--root", root], {
    encoding: "utf8",
    timeout: 30_000,
    // 清掉宿主沙箱标记，避免在 WorkBuddy 会话内被沙箱拒绝分支提前返回；其余环境变量保留。
    env: {
      ...process.env,
      WORKBUDDY_PRODUCT_NAME: "",
      WORKBUDDY_IS_PACKAGED: "",
      WORKBUDDY_APP_NAME: "",
      CAPITALIST_WORKER_ID: "",
    },
  });
}

test("无根且未给目标：建根确认前不创建 .capitalist，非交互环境拒绝并退出 1", () => {
  const root = mkdtempSync(join(tmpdir(), "capitalist-root-gate-"));
  const r = runSupervise(root);
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;

  assert.equal(r.status, 1, `非交互环境应退出 1：\n${output}`);
  assert.ok(!existsSync(join(root, ".capitalist")), "用户尚未确认建根，不得提前写出 .capitalist 目录");
  assert.match(output, /capitalist supervise/, "应给出可执行的建根命令提示，而不是静默退出");
});
