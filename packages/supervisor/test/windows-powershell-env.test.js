/**
 * Windows PowerShell 兼容路径解析：未安装 PowerShell 7 的插件用户回退系统自带 5.1，
 * 不强制安装、不因探测 ENOENT 抛出。纯函数用假 exists 驱动，跨平台结果一致。
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const {win32} = require("node:path");
const {resolveWindowsPowerShellPath} = require("../dist/service/worker/WorkerCommand.js");

const WIN_ENV = {
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  SystemRoot: "C:\\Windows",
};

function resolveWith(exists, env = WIN_ENV) {
  return resolveWindowsPowerShellPath({platform: "win32", env, exists});
}

test("PowerShell 兼容路径：非 Windows 不注入", () => {
  assert.equal(
    resolveWindowsPowerShellPath({platform: "linux", env: WIN_ENV, exists: () => true}),
    null,
  );
});

test("PowerShell 兼容路径：已显式配置 CODEBUDDY_POWERSHELL_PATH 时不覆盖", () => {
  const env = {...WIN_ENV, CODEBUDDY_POWERSHELL_PATH: "D:\\custom\\pwsh.exe"};
  assert.equal(resolveWith(() => true, env), null);
});

test("PowerShell 兼容路径：优先选用标准位置的 64 位 PowerShell 7", () => {
  const ps7 = win32.join("C:\\Program Files", "PowerShell", "7", "pwsh.exe");
  const picked = resolveWith((p) => p === ps7);
  assert.equal(picked, ps7);
});

test("PowerShell 兼容路径：64 位 PS7 缺失时尝试 x86 安装目录", () => {
  const ps7X86 = win32.join("C:\\Program Files (x86)", "PowerShell", "7", "pwsh.exe");
  const picked = resolveWith((p) => p === ps7X86);
  assert.equal(picked, ps7X86);
});

test("PowerShell 兼容路径：均无 PS7 时回退系统自带 PowerShell 5.1", () => {
  const ps51 = win32.join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const picked = resolveWith((p) => p === ps51);
  assert.equal(picked, ps51);
});

test("PowerShell 兼容路径：标准位置都不存在时不注入，保留 CLI 原生 PATH 探测", () => {
  assert.equal(resolveWith(() => false), null);
});

test("PowerShell 兼容路径：单个候选探测抛错不阻断后续回退", () => {
  const ps51 = win32.join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const picked = resolveWith((p) => {
    if (p.includes("Program Files")) throw new Error("EACCES");
    return p === ps51;
  });
  assert.equal(picked, ps51);
});

test("PowerShell 兼容路径：缺少 SystemRoot 时按标准 C:\\Windows 拼接", () => {
  const env = {ProgramFiles: "C:\\Program Files"};
  const picked = resolveWith((p) => /WindowsPowerShell/.test(p), env);
  assert.equal(
    picked,
    win32.join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  );
});
