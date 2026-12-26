/**
 * 大范围搜索守卫的定向测试。
 *
 * 覆盖三层：静态识别规则（shell 与宿主文件工具）、申请记录的新种类与进行中复用、
 * 网关 searchGate 的批准、离线与敏感路径分支。规则测试不依赖文件系统；
 * 涉及盘符与 PowerShell/cmd 形态的用例只在 Windows 上断言，其余用例跨平台。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, mkdirSync, rmSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const {SearchScopeRules} = require("../dist/model/rules/SearchScopeRules.js");
const {GuardLedgerModel} = require("../dist/model/guard/GuardLedgerModel.js");
const {
  GUARD_KIND,
  GUARD_STATUS,
  GuardRequestsModel,
} = require("../dist/model/guard/GuardRequestsModel.js");
const {GuardGateGateway} = require("../dist/adapter/agent/GuardGateGateway.js");
const {PolicyModel} = require("../dist/model/policy/PolicyModel.js");

const isWindows = process.platform === "win32";

// 用平台原生绝对路径作为任务根，保证 normLocal(root) 与相对起点的归一基准一致。
const ROOT = resolve(tmpdir(), "capitalist-search-root");

function ctx(overrides = {}) {
  return {
    enabled: true,
    root: ROOT,
    allowRoots: [],
    blockHome: true,
    ...overrides,
  };
}

function shell(cmd, overrides) {
  return SearchScopeRules.of().inspectShell(cmd, ctx(overrides));
}

function fileTool(tool, input, overrides) {
  return SearchScopeRules.of().inspectFileTool(tool, input, ctx(overrides));
}

test("事故命令：find 从裸根递归被识别为整盘搜索", () => {
  const hit = shell('find / -maxdepth 6 -name "capitalist*" -type f 2>/dev/null | head -20');
  assert.ok(hit, "应命中");
  assert.strictEqual(hit.kind, "fs_root");
  assert.strictEqual(hit.tool, "find");
  assert.ok(hit.roots.includes("/"));
  assert.strictEqual(hit.hostTool, false);
});

test("find 的根形态：// 与 /* 同样命中，根后具体目录归 outside", () => {
  assert.strictEqual(shell("find // -name x").kind, "fs_root");
  assert.strictEqual(shell("find /* -name x").kind, "fs_root");
  const etc = shell("find /etc -name x");
  assert.ok(etc);
  assert.strictEqual(etc.kind, "outside");
  assert.ok(etc.roots.includes("/etc"));
});

test("点段折叠到根的变体仍命中，折叠后为具体目录的不归根", () => {
  for (const cmd of ["find /./ -name x", "find /. -name x", "find /root/.. -name x", "find /etc/../ -name x"]) {
    const hit = shell(cmd);
    assert.ok(hit, `${cmd} 应命中`);
    assert.strictEqual(hit.kind, "fs_root", `${cmd} 应识别为文件系统根`);
  }
  const etc = shell("find /etc/../etc -name x");
  assert.ok(etc);
  assert.strictEqual(etc.kind, "outside");
  assert.ok(etc.roots.includes("/etc/../etc"));
});

test("PowerShell 递归参数的唯一前缀缩写与全名同样识别", () => {
  // gci/get-childitem 的工具族固定按 Windows 开关解析，不依赖运行平台。
  assert.strictEqual(shell("gci -rec C:\\").kind, "drive_root");
  assert.strictEqual(shell("Get-ChildItem C:\\ -recurse").kind, "drive_root");
});

test("主目录根与主目录变量命中 home，受 block_home 开关控制", () => {
  assert.strictEqual(shell("find ~ -name x").kind, "home");
  assert.strictEqual(shell("find $HOME -name x").kind, "home");
  assert.strictEqual(shell('find "$USERPROFILE" -name x').kind, "home");
  assert.strictEqual(shell("find ~ -name x", {blockHome: false}), null);
  // 主目录下的具体子目录不是裸主目录根，仍按根外目录处理。
  const sub = shell("find ~/Documents -name x");
  assert.ok(sub);
  assert.strictEqual(sub.kind, "outside");
});

test("无法静态确认的变量起点归 unresolved", () => {
  const hit = shell('find "$ROOT_DIR" -name x');
  assert.ok(hit);
  assert.strictEqual(hit.kind, "unresolved");
  assert.strictEqual(hit.unresolved, true);
  assert.ok(hit.roots.includes("$ROOT_DIR"));
});

test("grep/rg/fd 族：模式位跳过，递归标志与天然递归分别判定", () => {
  assert.strictEqual(shell("rg capitalist /").kind, "fs_root", "rg 天然递归，模式后裸根命中");
  assert.strictEqual(shell("grep -r TODO /").kind, "fs_root");
  assert.strictEqual(shell("grep -rn TODO ~").kind, "home", "短选项簇中的 r 应识别");
  assert.strictEqual(shell("fd capitalist /").kind, "fs_root", "fd 第一个位置参数是模式");
  // 无递归标志的 grep 指向根外具体文件时不按搜索申请处理，交本机边界判定。
  assert.strictEqual(shell("grep TODO /etc/hosts"), null);
  // 无递归标志的 grep 从裸根发起仍属强根形态，拦截。
  assert.strictEqual(shell("grep TODO /").kind, "fs_root");
});

test("全盘索引工具无起点参数，调用即命中 index", () => {
  const locate = shell("locate capitalist");
  assert.ok(locate);
  assert.strictEqual(locate.kind, "index");
  assert.strictEqual(locate.tool, "locate");
  assert.strictEqual(shell("mdfind -name capitalist").kind, "index");
});

test("列目录类工具仅在递归标志下拦截，普通列一层放行", () => {
  assert.strictEqual(shell("ls -la"), null, "无起点列当前目录");
  assert.strictEqual(shell("ls /"), null, "非递归列根目录一层不按全盘搜索处理");
  assert.strictEqual(shell("ls -R /").kind, "fs_root");
  assert.strictEqual(shell("tree /").kind, "fs_root", "tree 天然递归展示");
});

test("内联解释器代码解包后递归识别", () => {
  const hit = shell("bash -c 'find / -name x'");
  assert.ok(hit);
  assert.strictEqual(hit.kind, "fs_root");
  const ps = shell('powershell -Command "Get-ChildItem C:\\ -Recurse"');
  if (isWindows) {
    assert.ok(ps, "Windows 下应解包 PowerShell 内联代码");
    assert.strictEqual(ps.kind, "drive_root");
  } else {
    assert.ok(ps === null || ps.kind === "drive_root");
  }
});

test("任务根内的常见搜索写法一律放行", () => {
  assert.strictEqual(shell('find . -name "*.ts"'), null);
  assert.strictEqual(shell("find ./src -type f"), null);
  assert.strictEqual(shell("rg TODO src/"), null);
  assert.strictEqual(shell("grep -r TODO ."), null);
  assert.strictEqual(shell(`find ${ROOT} -name x`), null, "任务根绝对路径");
  assert.strictEqual(shell("npm test"), null);
});

test("Unix 反斜杠转义不误判为根搜索", () => {
  const execCmd = "find framework-cache/src -name 'ICacheManager.java' -exec sh -c 'echo ---$1; head -30 \"$1\"' _ {} \\;";
  assert.strictEqual(shell(execCmd), null, "转义分号残留的反斜杠不是搜索起点");
  assert.strictEqual(shell("find src \\\n  -name x"), null, "行尾续行反斜杠不是搜索起点");
  assert.strictEqual(shell("find \\. -name x"), null, "转义点号等价于当前目录");
  assert.strictEqual(shell("find '\\' -name x"), null, "引号内的反斜杠视为普通文件名");
});

test("反斜杠转义还原后真实全盘搜索仍命中", () => {
  const escapedRoot = shell("find \\/ -name x");
  assert.ok(escapedRoot, "转义后的根路径仍命中");
  assert.strictEqual(escapedRoot.kind, "fs_root");
  assert.ok(escapedRoot.roots.includes("/"));

  const up = "../".repeat(ROOT.split(/[\\/]/).filter(Boolean).length + 2);
  const escaped = shell(`find ${up} -name x`);
  assert.ok(escaped, "相对路径逐级向上到达文件系统根仍命中");
  if (!isWindows) assert.strictEqual(escaped.kind, "fs_root");
});

test("重定向目标与 /dev/null 不被误判为搜索起点", () => {
  assert.strictEqual(shell("find . -name x 2> /dev/null"), null);
  assert.strictEqual(shell("find . -name x 2>/dev/null | head"), null);
});

test("allow_roots 内的起点放行，search_guard 关闭后整体不判定", () => {
  assert.strictEqual(shell("find /opt/tools -name x", {allowRoots: ["/opt/tools"]}), null);
  assert.strictEqual(shell("find / -name x", {enabled: false}), null);
});

test("宿主 Glob/Grep：无 path 时从 Glob pattern 识别根前缀，Grep 正则不推断", () => {
  const globRoot = fileTool("Glob", {pattern: "/**/*.ts"});
  assert.ok(globRoot);
  assert.strictEqual(globRoot.kind, "fs_root");
  assert.strictEqual(globRoot.hostTool, true);
  assert.strictEqual(globRoot.tool, "Glob");

  const globPath = fileTool("Glob", {pattern: "**/*.ts", path: "/"});
  assert.strictEqual(globPath.kind, "fs_root");

  assert.strictEqual(fileTool("Glob", {pattern: "src/**/*.ts", path: ROOT}), null);

  const grepHome = fileTool("Grep", {pattern: "TODO", path: "~"});
  assert.ok(grepHome);
  assert.strictEqual(grepHome.kind, "home");

  assert.strictEqual(fileTool("Grep", {pattern: "TODO", path: join(ROOT, "src")}), null);
  // Grep 无 path 时 pattern 是正则，不得当成路径推断。
  assert.strictEqual(fileTool("Grep", {pattern: "/etc/passwd"}), null);
});

test("Windows 形态：盘符根、where /r 与 cmd dir /s", {skip: !isWindows}, () => {
  assert.strictEqual(shell("find C:\\ -name x").kind, "drive_root");
  assert.strictEqual(shell("where /r C:\\ capitalist*").kind, "drive_root");
  assert.strictEqual(shell("dir C:\\ /s").kind, "drive_root");
  assert.strictEqual(shell("Get-ChildItem D:\\ -Recurse").kind, "drive_root");
  // 盘符下的具体目录归 outside，而非盘根。
  const sub = shell("find D:\\work\\other -name x");
  assert.strictEqual(sub.kind, "outside");
});

// ---- 记录：search 种类折叠与进行中复用 ----

function tmpRoot() {
  const dir = mkdtempSync(join(tmpdir(), "capitalist-search-"));
  for (const d of [
    "runtime", "ledger", "model", "board", "config", "meta", "workers", "sessions",
    "inbox", "mq", "guard", "brain", "reload", "locks", "archive", ".root",
  ]) {
    mkdirSync(join(dir, ".capitalist", d), {recursive: true});
  }
  return dir;
}

function appendSearch(root, {paths = ["/"], action = "read"} = {}) {
  const id = GuardLedgerModel.of().newGuardId("5-1");
  GuardLedgerModel.of().appendRequest(root, {
    id,
    at: new Date().toISOString(),
    atTs: Date.now() / 1000,
    kind: GUARD_KIND.search,
    action,
    tool: "find",
    command: "find / -name x",
    paths,
    worker: "5-P1",
    dispatch: "5-1",
  });
  return id;
}

test("search 申请正确折叠，无需补理由即进入裁决集合", () => {
  const root = tmpRoot();
  try {
    const id = appendSearch(root, {paths: ["/"]});
    const rec = GuardRequestsModel.of().readGuardRequests(root).find((r) => r.id === id);
    assert.ok(rec);
    assert.strictEqual(rec.kind, GUARD_KIND.search);
    assert.strictEqual(rec.action, "read");
    // 大范围搜索的判定信息在入队时已齐备，无需工作进程补理由即进入可裁决集合。
    assert.deepStrictEqual(GuardRequestsModel.of().reasonedGuardRequests(root).map((r) => r.id), [id]);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("findActiveByFingerprint 只复用 open/escalated，拒绝与批准后不阻挡重新申请", () => {
  const root = tmpRoot();
  try {
    const fpOf = (paths) => GuardLedgerModel.of().fingerprintOf(GUARD_KIND.search, "read", paths);

    // open 与 escalated 是同一申请的状态推进，在用户裁决前持续复用，避免 worker 重试产生多条。
    const id = appendSearch(root, {paths: ["/"]});
    assert.strictEqual(GuardRequestsModel.of().findActiveByFingerprint(root, fpOf(["/"]))?.id, id, "open 命中");
    GuardLedgerModel.of().appendDecision(root, id, "escalate", "supervisor", "转用户");
    assert.strictEqual(
      GuardRequestsModel.of().findActiveByFingerprint(root, fpOf(["/"]))?.status,
      GUARD_STATUS.escalated,
      "escalated 仍在流程中，复用同一申请",
    );

    // 已拒绝与已批准的申请属于结案状态，其指纹不再占用进行中查询；用独立起点避免与上一条互相干扰。
    const deniedId = appendSearch(root, {paths: ["/denied-root"]});
    GuardLedgerModel.of().appendDecision(root, deniedId, "deny", "user", "拒绝");
    assert.strictEqual(GuardRequestsModel.of().findActiveByFingerprint(root, fpOf(["/denied-root"])), null);

    const allowedId = appendSearch(root, {paths: ["/allowed-root"]});
    GuardLedgerModel.of().appendDecision(root, allowedId, "allow", "user", "允许一次");
    assert.strictEqual(GuardRequestsModel.of().findActiveByFingerprint(root, fpOf(["/allowed-root"])), null);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

// ---- 网关 searchGate ----

function fakeHook() {
  return {
    passthrough: () => ({code: 0}),
    deny: (message) => ({code: 2, stdout: message}),
  };
}

function baseOf(root, hook, offline = false, extra = {}) {
  return {
    hook,
    event: {
      point: "PreToolUse",
      tool: "Bash",
      sessionId: "sess-1",
      toolInput: {command: "find / -name x"},
      ...extra,
    },
    root,
    policy: PolicyModel.of().loadPolicy("minimal"),
    offline,
    violate: () => ({nth: 1}),
  };
}

test("searchGate：未批准时拒绝并入队，回执含申请编号与替代写法", () => {
  const root = tmpRoot();
  try {
    const hook = fakeHook();
    const hit = SearchScopeRules.of().inspectShell("find / -name x", ctx({root}));
    const decision = GuardGateGateway.of().searchGate(baseOf(root, hook), hit);
    assert.strictEqual(decision.code, 2);
    assert.match(decision.stdout, /搜索范围受限/);
    assert.match(decision.stdout, /capitalist justify/);
    const open = GuardRequestsModel.of().openGuardRequests(root);
    assert.strictEqual(open.length, 1);
    assert.strictEqual(open[0].kind, GUARD_KIND.search);
    assert.strictEqual(open[0].action, "read", "搜索固定按只读绑定指纹");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("searchGate：宿主工具命中统一入队交由监工裁决，回执提示等待监工", () => {
  const root = tmpRoot();
  try {
    const hook = fakeHook();
    const hit = fileTool("Glob", {pattern: "/**/*.ts"}, {root});
    const decision = GuardGateGateway.of().searchGate(baseOf(root, hook, false, {tool: "Glob"}), hit);
    assert.strictEqual(decision.code, 2);
    assert.match(decision.stdout, /等待监工裁决/);
    const rec = GuardRequestsModel.of().openGuardRequests(root)[0];
    assert.strictEqual(rec.kind, GUARD_KIND.search);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("searchGate：用户批准后放行并标记已使用", () => {
  const root = tmpRoot();
  try {
    const hook = fakeHook();
    const hit = SearchScopeRules.of().inspectShell("find / -name x", ctx({root}));
    const first = GuardGateGateway.of().searchGate(baseOf(root, hook), hit);
    const id = first.stdout.match(/申请 (\S+?)[，。]/)?.[1];
    assert.ok(id, "回执应含申请编号");
    GuardLedgerModel.of().appendDecision(root, id, "allow", "user", "允许一次");

    const second = GuardGateGateway.of().searchGate(baseOf(root, hook), hit);
    assert.deepStrictEqual(second, {code: 0}, "批准后 passthrough");
    const rec = GuardRequestsModel.of().readGuardRequests(root).find((r) => r.id === id);
    assert.strictEqual(rec.used, true);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("searchGate：监工离线时拒绝且不入队", () => {
  const root = tmpRoot();
  try {
    const hook = fakeHook();
    const hit = SearchScopeRules.of().inspectShell("find / -name x", ctx({root}));
    const decision = GuardGateGateway.of().searchGate(baseOf(root, hook, true), hit);
    assert.strictEqual(decision.code, 2);
    assert.match(decision.stdout, /监工不在线/);
    assert.strictEqual(GuardRequestsModel.of().readGuardRequests(root).length, 0);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test("searchGate：敏感起点硬拒，不产生申请", () => {
  const root = tmpRoot();
  try {
    const hook = fakeHook();
    const hit = {
      kind: "outside",
      roots: ["~/.ssh"],
      tool: "find",
      evidence: "find ~/.ssh -name x",
      unresolved: false,
      hostTool: false,
    };
    const decision = GuardGateGateway.of().searchGate(baseOf(root, hook), hit);
    assert.strictEqual(decision.code, 2);
    assert.match(decision.stdout, /敏感|不允许搜索/);
    assert.strictEqual(GuardRequestsModel.of().readGuardRequests(root).length, 0);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
