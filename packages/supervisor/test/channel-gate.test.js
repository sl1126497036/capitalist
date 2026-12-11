/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 通道闸与安装选择。
 *
 * 覆盖两处行为：登录态不可用时禁止推进，以及 install 在未指定宿主时不写入任何配置。
 * 这两条取决于用户环境，因此按 CLI 与文件层验证，不依赖本机是否安装宿主。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {spawnSync} = require("node:child_process");

const {ChannelModel} = require("../dist/model/message/ChannelModel.js");
const {ChannelGateService} = require("../dist/service/loop/ChannelGateService.js");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-channel-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(root, ".capitalist", _d), {recursive: true});
  return root;
}

function runCli(args, env = {}) {
  const r = spawnSync(process.execPath, [join(__dirname, "..", "dist", "api", "cli", "CliEntry.js"), ...args], {
    encoding: "utf8",
    input: "",
    env: {...process.env, ...env},
  });
  return {code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`};
}

test("通道不可用：写入后读到同一原因", () => {
  const root = sandbox();
  ChannelGateService.of().markChannelDown(root, "登录态不可用");
  const down = ChannelModel.of().readChannelDown(root);
  assert.ok(down, "刚写入的记录应当可读");
  assert.equal(down.reason, "登录态不可用");
});

test("通道不可用：恢复后记录消失", () => {
  const root = sandbox();
  ChannelGateService.of().markChannelDown(root, "登录态不可用");
  ChannelGateService.of().markChannelUp(root);
  assert.equal(ChannelModel.of().readChannelDown(root), null);
  assert.equal(existsSync(ChannelModel.of().channelFile(root)), false, "恢复后不保留状态文件");
});

test("通道不可用：超过有效期按可用处理", () => {
  const root = sandbox();
  const stale = new Date(Date.now() - 6 * 60_000).toISOString();
  writeFileSync(ChannelModel.of().channelFile(root), JSON.stringify({
    ok: false,
    reason: "登录态不可用",
    at: stale
  }), "utf8");
  assert.equal(ChannelModel.of().readChannelDown(root), null, "过期记录不应继续阻止恢复后的派单");
});

test("通道不可用：状态文件损坏时不阻断", () => {
  const root = sandbox();
  writeFileSync(ChannelModel.of().channelFile(root), "{ not json", "utf8");
  assert.equal(ChannelModel.of().readChannelDown(root), null);
});

test("install：未指定宿主时不写入，退出码非零", () => {
  const root = sandbox();
  /* 先用一条已知记录占位，再确认 install 没有改动任务根内的任何文件。 */
  ChannelGateService.of().markChannelDown(root, "占位");
  const before = readFileSync(ChannelModel.of().channelFile(root), "utf8");
  const r = runCli(["install", "--dry-run", "--root", root]);
  assert.equal(r.code, 1, `未指定宿主应当失败：${r.out}`);
  assert.ok(r.out.includes("未指定宿主"), `提示要说明如何指定：${r.out}`);
  assert.equal(readFileSync(ChannelModel.of().channelFile(root), "utf8"), before);
});

test("auth：命令已移除，不再读写令牌文件", () => {
  const home = mkdtempSync(join(tmpdir(), "capitalist-auth-home-"));
  const r = runCli(["auth", "status"], {HOME: home, CAPITALIST_LANG: "zh"});
  assert.equal(r.code, 0, `说明性输出即返回 0：${r.out}`);
  assert.ok(r.out.includes("已移除"), `要直接说明现状：${r.out}`);
});
