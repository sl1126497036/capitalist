/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * `WorkerHandle` 的单测：句柄创建、相位推进、退出回调、终止幂等与退订。
 *
 * 全部用 `node -e` 风格的占位脚本作为 worker（与 `orphan.test.js` 同源），验证的是进程编排，不是模型行为。
 */

const test = require("node:test");
const assert = require("node:assert");
const {mkdtempSync, readFileSync, writeFileSync, existsSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

const {WorkersModel} = require("../dist/model/record/WorkersModel.js");
const {RootInitModel} = require("../dist/model/policy/RootInitModel.js");
const {WorkerHandle} = require("../dist/service/worker/WorkerHandle.js");

function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "capitalist-handle-"));
  RootInitModel.of().createTaskRoot({target: "句柄测试", policySpec: "minimal", root: base});
  return base;
}

/** 写一个占位 worker 脚本；`.js` 后缀使启动器改由当前 node 执行。 */
function script(root, name, code) {
  const p = join(root, `${name}.js`);
  writeFileSync(p, `${code}\n`, "utf8");
  return p;
}

const dispatch = (id) => ({id, at: new Date().toISOString(), stage: "S0", action: "验证句柄", status: "open"});

function launch(root, id = "D-h") {
  return WorkerHandle.start({
    root,
    target: "句柄测试",
    host: "custom",
    dispatch: dispatch(id),
  });
}

function withBin(file, fn) {
  const saved = process.env.CAPITALIST_WORKER_BIN;
  process.env.CAPITALIST_WORKER_BIN = file;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (saved === undefined) delete process.env.CAPITALIST_WORKER_BIN;
      else process.env.CAPITALIST_WORKER_BIN = saved;
    });
}

/** 收尾：直接发 SIGKILL，不经 `terminate`（后者在同步阻塞里等不到回收，会空等数秒）。 */
function cleanup(h) {
  try {
    process.kill(h.pid, "SIGKILL");
  } catch {
    /* 已退出 */
  }
  h.dispose();
}

async function waitFor(pred, ms = 8000, step = 50) {
  const deadline = Date.now() + ms;
  for (; ;) {
    const v = pred();
    if (v) return v;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, step));
  }
}

test("H1 启动返回句柄：owned、pid、相位与记录状态", async () => {
  const root = sandbox();
  const bin = script(root, "hold", "setTimeout(() => {}, 600000);");
  await withBin(bin, async () => {
    const h = launch(root);
    try {
      assert.equal(h.owned, true);
      assert.ok(h.pid > 0, "应持有 pid");
      assert.equal(h.phase, "starting");
      assert.equal(h.record.status, "starting");
      assert.equal(h.record.supervisor_pid, process.pid);
    } finally {
      cleanup(h);
    }
  });
});

test("H2 首输出推进相位并写回记录", async () => {
  const root = sandbox();
  const bin = script(root, "talk", 'console.log("ready");\nsetTimeout(() => {}, 600000);');
  await withBin(bin, async () => {
    const h = launch(root);
    try {
      const ok = await waitFor(() => h.phase === "running");
      assert.ok(ok, `相位仍为 ${h.phase}`);
      const rec = WorkersModel.of().loadWorker(root, h.id);
      assert.equal(rec.status, "running", "首次输出后记录应为运行态");
    } finally {
      cleanup(h);
    }
  });
});

test("H3 退出回调只调一次，带退出码", async () => {
  const root = sandbox();
  const bin = script(root, "bye", "process.exit(0);");
  await withBin(bin, async () => {
    const h = launch(root);
    const seen = [];
    h.onExit((e) => seen.push(e));
    const ok = await waitFor(() => seen.length > 0);
    assert.ok(ok, "退出回调未触发");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(seen.length, 1, "回调应只调一次");
    assert.equal(seen[0].code, 0);
    assert.equal(seen[0].failed, false);
    assert.equal(h.phase, "exited");
    h.dispose();
  });
});

test("H4 退订函数撤销登记；相位已终态时补调一次", async () => {
  const root = sandbox();
  const bin = script(root, "bye2", "process.exit(3);");
  await withBin(bin, async () => {
    const h = launch(root);
    let first = 0;
    let second = 0;
    h.onExit(() => {
      first += 1;
    });
    const off = h.onExit(() => {
      second += 1;
    });
    off();
    assert.ok(await waitFor(() => first > 0), "首个回调未触发");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(first, 1);
    assert.equal(second, 0, "退订后不应再被调用");
    assert.equal(h.phase, "failed");

    /* 晚登记：相位已终态，立即同步回调一次 */
    let late = 0;
    const offLate = h.onExit(() => {
      late += 1;
    });
    assert.equal(late, 1, "终态后的登记应立即回填");
    assert.equal(typeof offLate, "function");
    h.dispose();
  });
});

test("H5 终止幂等：两次返回同一结果，进程已退出", async () => {
  const root = sandbox();
  const bin = script(root, "hold2", "setTimeout(() => {}, 600000);");
  await withBin(bin, async () => {
    const h = launch(root);
    /*
     * `killTree` 是同步的：子进程退出后要等事件循环回收，同步轮询里无法观察到“已退出”，
     * 因此对本进程的子进程可能返回 `unconfirmed`（既有口径，见 terminate.ts）。断言放在幂等与相位上。
     */
    const a = h.terminate("第一次");
    const b = h.terminate("第二次");
    assert.equal(a, b, "第二次应返回首次结果");
    assert.ok(["term", "kill", "gone", "unconfirmed"].includes(a), `意外结果 ${a}`);
    assert.ok(h.phase === "terminated" || h.phase === "unconfirmed", `相位 ${h.phase}`);
    const gone = await waitFor(() => {
      try {
        process.kill(h.pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 3000);
    assert.ok(gone, "进程应已退出");
    h.dispose();
    h.dispose();
  });
});

test("H6 可见窗口仅 Windows：非 win32 抛错", () => {
  if (process.platform === "win32") return;
  const root = sandbox();
  assert.throws(
    () => WorkerHandle.startVisible({root, target: "可见", host: "custom", dispatch: dispatch("D-v")}),
    /仅 Windows 可用/,
  );
});

test("H7 启动错误进相位与记录，且不抛未捕获异常", async () => {
  const root = sandbox();
  /* 无可执行权限、也无 .js 后缀：spawn 直接 EACCES，改由异步 error 事件上报。 */
  const bin = join(root, "no-exec.bin");
  writeFileSync(bin, "not an executable\n", {encoding: "utf8", mode: 0o644});
  await withBin(bin, async () => {
    const h = launch(root);
    const ok = await waitFor(() => h.phase === "failed");
    assert.ok(ok, `相位仍为 ${h.phase}`);
    assert.equal(h.exitCode, -1);
    const rec = WorkersModel.of().loadWorker(root, h.id);
    assert.equal(rec.status, "failed");
    assert.equal(rec.exit_code, -1);
    h.dispose();
  });
});

test("H8 dispose 撤销静默自检；重复调用不抛", async () => {
  const root = sandbox();
  const bin = script(root, "mute", "setTimeout(() => {}, 600000);");
  const saved = process.env.CAPITALIST_SILENT_PROBE_MS;
  process.env.CAPITALIST_SILENT_PROBE_MS = "100";
  try {
    await withBin(bin, async () => {
      const h = launch(root);
      h.dispose();
      h.dispose();
      await new Promise((r) => setTimeout(r, 400));
      const log = existsSync(h.log) ? readFileSync(h.log, "utf8") : "";
      assert.ok(!log.includes("[silent]"), `日志仍写了自检：${log}`);
      cleanup(h);
    });
  } finally {
    if (saved === undefined) delete process.env.CAPITALIST_SILENT_PROBE_MS;
    else process.env.CAPITALIST_SILENT_PROBE_MS = saved;
  }
});
