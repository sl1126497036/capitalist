/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 越界与删除申请的记录。
 *
 * 守三件事：批准按动作与路径集合绑定；一次批准只用一次；补理由不改变待裁决状态。
 * 这三条是“一次一批准”的全部判据，任一条退化都会让批准变成时间窗内的通行证。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, rmSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");

const {GuardLedgerModel} = require("../dist/model/guard/GuardLedgerModel.js");
const {GuardRequestsModel} = require("../dist/model/guard/GuardRequestsModel.js");

function tmpRoot() {
  const dir = mkdtempSync(join(tmpdir(), "capitalist-guard-req-"));
  for (const _d of ["runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions", "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root"]) mkdirSync(join(dir, ".capitalist", _d), {recursive: true});
  return dir;
}

function add(root, paths, action = "write", kind = "outside") {
  const id = GuardLedgerModel.of().newGuardId("185-2");
  GuardLedgerModel.of().appendRequest(root, {
    id,
    at: new Date().toISOString(),
    atTs: Date.now() / 1000,
    kind,
    action,
    tool: "Bash",
    command: "echo x > /tmp/x",
    paths,
    worker: "1",
    dispatch: "d1",
    stage: "S1",
  });
  return id;
}

test("申请编号：归属任务号-G-毫秒，无派单归 S0，脚本审核记 S", () => {
  const scoped = GuardLedgerModel.of().newGuardId("185-2");
  const loose = GuardLedgerModel.of().newGuardId("");
  const script = GuardLedgerModel.of().newScriptId("185-2");
  assert.match(scoped, /^185-G-\d+(?:-\d+)?$/, "越界与删除申请归所属派单的任务号");
  assert.match(loose, /^S0-G-\d+(?:-\d+)?$/, "无派单的申请归 S0");
  assert.match(script, /^185-S-\d+(?:-\d+)?$/, "脚本审核沿用独立段位 S");
});

test("申请号显示：新形态补 #，旧的临时串原样返回", async () => {
  const {guardNo} = await import(join(PKG, "web", "src", "lib", "no.js"));
  assert.strictEqual(guardNo("185-G-1797254000000"), "#185-G-1797254000000");
  assert.strictEqual(guardNo("S0-G-1797254000000"), "#S0-G-1797254000000");
  assert.strictEqual(guardNo("185-S-1797254000000"), "#185-S-1797254000000");
  assert.strictEqual(guardNo("G-mxo716ksier"), "G-mxo716ksier", "历史编号不为临时串补 #");
});

test("指纹与路径顺序、重复无关", () => {
  const a = GuardLedgerModel.of().fingerprintOf("outside", "write", ["/tmp/a", "/tmp/b"]);
  const b = GuardLedgerModel.of().fingerprintOf("outside", "write", ["/tmp/b", "/tmp/a", "/tmp/a"]);
  assert.strictEqual(a, b);
});

test("动作不同则指纹不同，读的批准不能用于写", () => {
  assert.notStrictEqual(
    GuardLedgerModel.of().fingerprintOf("outside", "read", ["/tmp/a"]),
    GuardLedgerModel.of().fingerprintOf("outside", "write", ["/tmp/a"]),
  );
});

test("新申请处于待裁决，补理由后进入可裁决集合", () => {
  const root = tmpRoot();
  const id = add(root, ["/tmp/a"]);
  assert.deepStrictEqual(GuardRequestsModel.of().openGuardRequests(root).map((r) => r.id), [id]);
  assert.deepStrictEqual(GuardRequestsModel.of().reasonedGuardRequests(root), []);

  GuardLedgerModel.of().appendReason(root, id, "核对构建配置");
  assert.deepStrictEqual(GuardRequestsModel.of().reasonedGuardRequests(root).map((r) => r.id), [id]);
  assert.strictEqual(GuardRequestsModel.of().readGuardRequests(root)[0].reason, "核对构建配置");
});

test("补理由时可合并路径，一条申请覆盖整批操作", () => {
  const root = tmpRoot();
  const id = add(root, ["/tmp/a"]);
  GuardLedgerModel.of().appendReason(root, id, "同一批迁移", ["/tmp/a", "/tmp/b"]);
  assert.deepStrictEqual(GuardRequestsModel.of().readGuardRequests(root)[0].paths, ["/tmp/a", "/tmp/b"]);
});

test("批准命中相同动作与路径，使用一次后失效", () => {
  const root = tmpRoot();
  const id = add(root, ["/tmp/a", "/tmp/b"]);
  assert.strictEqual(GuardRequestsModel.of().approvedFor(root, "outside", "write", ["/tmp/b", "/tmp/a"]), null);

  GuardLedgerModel.of().appendDecision(root, id, "allow", "supervisor", "与派单目标一致");
  const hit = GuardRequestsModel.of().approvedFor(root, "outside", "write", ["/tmp/a", "/tmp/b"]);
  assert.ok(hit);
  assert.strictEqual(hit.id, id);

  GuardLedgerModel.of().markGuardUsed(root, id);
  assert.strictEqual(GuardRequestsModel.of().approvedFor(root, "outside", "write", ["/tmp/a", "/tmp/b"]), null);
});

test("拒绝不产生批准", () => {
  const root = tmpRoot();
  const id = add(root, ["/tmp/a"]);
  GuardLedgerModel.of().appendDecision(root, id, "deny", "supervisor", "与目标无关", "改用项目内的配置");
  assert.strictEqual(GuardRequestsModel.of().approvedFor(root, "outside", "write", ["/tmp/a"]), null);
  assert.strictEqual(GuardRequestsModel.of().readGuardRequests(root)[0].alternative, "改用项目内的配置");
});

test("转用户裁决不是批准", () => {
  const root = tmpRoot();
  const id = add(root, ["/tmp/a"]);
  GuardLedgerModel.of().appendDecision(root, id, "escalate", "supervisor", "无法判定");
  assert.strictEqual(GuardRequestsModel.of().readGuardRequests(root)[0].status, "escalated");
  assert.strictEqual(GuardRequestsModel.of().approvedFor(root, "outside", "write", ["/tmp/a"]), null);
});

test("同一指纹的待裁决申请不重复入队", () => {
  const root = tmpRoot();
  const id = add(root, ["/tmp/a"]);
  const fp = GuardLedgerModel.of().fingerprintOf("outside", "write", ["/tmp/a"]);
  assert.strictEqual(GuardRequestsModel.of().findOpenByFingerprint(root, fp)?.id, id);
});

test("删除申请与越界申请互不覆盖", () => {
  const root = tmpRoot();
  const id = add(root, ["/tmp/a"], "delete", "delete");
  GuardLedgerModel.of().appendDecision(root, id, "allow", "supervisor", "确认是临时产物");
  assert.ok(GuardRequestsModel.of().approvedFor(root, "delete", "delete", ["/tmp/a"]));
  assert.strictEqual(GuardRequestsModel.of().approvedFor(root, "outside", "delete", ["/tmp/a"]), null);
});

test("越界只读批准本派单内复用：同派单重复命中，跨派单与无上下文不命中", () => {
  const root = tmpRoot();
  const id = add(root, ["/usr/libexec/java_home"], "read", "outside");
  GuardLedgerModel.of().appendDecision(root, id, "allow", "supervisor", "工具链只读", "", "dispatch");
  // 同派单命中
  assert.ok(GuardRequestsModel.of().approvedFor(root, "outside", "read", ["/usr/libexec/java_home"], "d1"));
  // 使用一次后仍命中（本派单复用，不因 `used` 失效）
  GuardLedgerModel.of().markGuardUsed(root, id);
  assert.ok(GuardRequestsModel.of().approvedFor(root, "outside", "read", ["/usr/libexec/java_home"], "d1"));
  // 跨派单不命中
  assert.strictEqual(
    GuardRequestsModel.of().approvedFor(root, "outside", "read", ["/usr/libexec/java_home"], "d2"),
    null,
  );
  // 无派单上下文不命中复用
  assert.strictEqual(GuardRequestsModel.of().approvedFor(root, "outside", "read", ["/usr/libexec/java_home"]), null);
});

test("写入批准仍一次一用，不因作用域放宽", () => {
  const root = tmpRoot();
  const id = add(root, ["/tmp/a"], "write", "outside");
  GuardLedgerModel.of().appendDecision(root, id, "allow", "supervisor", "与目标一致");
  assert.ok(GuardRequestsModel.of().approvedFor(root, "outside", "write", ["/tmp/a"], "d1"));
  GuardLedgerModel.of().markGuardUsed(root, id);
  assert.strictEqual(GuardRequestsModel.of().approvedFor(root, "outside", "write", ["/tmp/a"], "d1"), null);
});
