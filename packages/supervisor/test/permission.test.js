/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/** 权限模式判定的不变量。 */

const test = require("node:test");
const assert = require("node:assert");
const {PermissionRules} = require("../dist/model/rules/PermissionRules.js");
test("未知权限模式名按 deny 处理，不改用 default", () => {
  assert.equal(PermissionRules.of().decide("plan_mode_typo", "allow", "write"), "deny");
  assert.equal(PermissionRules.of().decide("", "allow", "write"), "deny");
  assert.equal(PermissionRules.of().decide(null, "allow", "read"), "deny");
  assert.equal(PermissionRules.of().normalizeMode("PLAN"), "plan");
  assert.equal(PermissionRules.of().normalizeMode("accept-edits"), "accept_edits");
  assert.equal(PermissionRules.of().normalizeMode("nope"), null);
});

test("红线强度不被权限模式放宽：除 bypass 外 deny 仍是 deny", () => {
  for (const mode of PermissionRules.of().modeNames()) {
    if (mode === "bypass") continue;
    assert.equal(PermissionRules.of().decide(mode, "BLOCK", "command"), "deny", `${mode} 不应放宽 BLOCK`);
    assert.equal(PermissionRules.of().decide(mode, "deny", "write"), "deny", `${mode} 不应放宽写入的 deny`);
  }
  // bypass 是显式例外：不拦，但仍由调用方记账
  assert.equal(PermissionRules.of().decide("bypass", "BLOCK", "command"), "allow");
});

test("plan 只禁改不禁读", () => {
  assert.equal(PermissionRules.of().decide("plan", "allow", "write"), "deny");
  assert.equal(PermissionRules.of().decide("plan", "allow", "delete"), "deny");
  assert.equal(PermissionRules.of().decide("plan", "allow", "read"), "allow");
  // 命令类按规则原判：红线本身即底线，无需权限模式再收紧
  assert.equal(PermissionRules.of().decide("plan", "PASS", "command"), "allow");
});

test("accept_edits 只放宽写入的 ask，不放宽写入的 deny", () => {
  assert.equal(PermissionRules.of().decide("accept_edits", "ask", "write"), "allow");
  assert.equal(PermissionRules.of().decide("accept_edits", "deny", "write"), "deny");
  assert.equal(PermissionRules.of().decide("accept_edits", "ask", "read"), "ask");
  assert.equal(PermissionRules.of().decide("accept_edits", "ask", "command"), "ask");
});

test("旧名兼容：BLOCK/NEED_USER/WARN/justify 都能识别", () => {
  assert.equal(PermissionRules.of().severity("BLOCK"), "deny");
  assert.equal(PermissionRules.of().severity("NEED_USER"), "ask");
  assert.equal(PermissionRules.of().severity("WARN"), "allow");
  assert.equal(PermissionRules.of().severity("justify"), "ask");
  // 未知动作按最严处理
  assert.equal(PermissionRules.of().severity("whatever"), "deny");
});

test("权限模式优先级：命令行 > 环境变量 > 会话 > 守卫", () => {
  assert.equal(PermissionRules.of().resolveMode({cli: "plan", env: "bypass"}), "plan");
  assert.equal(PermissionRules.of().resolveMode({env: "bypass", session: "plan"}), "bypass");
  assert.equal(PermissionRules.of().resolveMode({session: "plan", policy: {mode: "bypass"}}), "plan");
  assert.equal(PermissionRules.of().resolveMode({policy: {mode: "accept_edits"}}), "accept_edits");
  assert.equal(PermissionRules.of().resolveMode({}), "default");
  // 非法值不得遮蔽后面的合法来源
  assert.equal(PermissionRules.of().resolveMode({cli: "bogus", session: "plan"}), "plan");
});
