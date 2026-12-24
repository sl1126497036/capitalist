/** 结构守卫：将文件规模与模块边界写成断言，避免拆分后再次增长。 */

const test = require("node:test");
const assert = require("node:assert");
const {readdirSync, readFileSync, statSync, existsSync} = require("node:fs");
const {join, posix, relative, resolve, sep} = require("node:path");

const PKG = resolve(__dirname, "..");
const SRC = join(PKG, "src");
const BASELINE_FILE = join(__dirname, "structure.baseline.json");
const WHITELIST_FILE = join(__dirname, "structure.whitelist.json");

/** 新文件的规模上限。超出的既有文件登记在基线里，只准减不准增。 */
const MAX_LINES = 800;
/** 基线条目上限。到顶说明拆分没有进展，仅将超标文件换了位置。 */
const BASELINE_MAX_ENTRIES = 20;

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function rel(file) {
  return relative(PKG, file).split(sep).join("/");
}

function baseline() {
  if (!existsSync(BASELINE_FILE)) return {};
  return JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
}

/** 规则10–13 的白名单。缺文件时返回空表，便于先上判据再补基线。 */
function whitelist() {
  if (!existsSync(WHITELIST_FILE)) return {};
  return JSON.parse(readFileSync(WHITELIST_FILE, "utf8"));
}

/** 取出一个 .ts 文件里的相对 import 说明符；`node:` 与第三方包不算跨层。 */
function importSpecs(text) {
  return [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
}

/** 将 `from` 的说明符解析为 `src/` 下的仓库相对路径（补 `.ts`）。 */
function targetOf(from, spec) {
  const t = posix.normalize(posix.join(posix.dirname(from), spec));
  return t.endsWith(".ts") ? t : `${t}.ts`;
}

/**
 * 白名单条目的三条不变量：键不重复、带批次、理由不少于 8 个字。
 * 无主的豁免会使“只减不增”失去复核入口，因此在每条规则中先校验。
 */
function assertEntries(label, entries, keyOf) {
  const seen = new Set();
  const bad = [];
  for (const e of entries) {
    const key = keyOf(e);
    if (seen.has(key)) bad.push(`重复条目：${key}`);
    seen.add(key);
    if (!e.batch) bad.push(`缺 batch：${key}`);
    if (!e.why || [...e.why].length < 8) bad.push(`why 少于 8 个字：${key}`);
  }
  assert.deepEqual(bad, [], `${label} 的白名单条目不合规：\n${bad.join("\n")}`);
}

test("规则1：单文件行数不超上限，已超标的只准减不准增", () => {
  const known = baseline();
  const offenders = [];
  for (const file of walk(SRC)) {
    const lines = readFileSync(file, "utf8").split("\n").length;
    const cap = known[rel(file)] ?? MAX_LINES;
    if (lines > cap) offenders.push(`${rel(file)}: ${lines} 行，上限 ${cap}`);
  }
  assert.deepEqual(
    offenders,
    [],
    `文件超过规模上限：\n${offenders.join("\n")}\n` +
    "新增代码请拆到新文件；确需保留时把 test/structure.baseline.json 的对应值调到当前行数。",
  );
});

test("规则2：core 不引用上层目录", () => {
  /* core 按领域分了子目录，反向引用要穿透任意层数，不能仅识别一级。 */
  const forbidden = /from "(?:\.\.\/)+(service|api|adapter)\//;
  const offenders = [];
  for (const file of [...walk(join(SRC, "model")), ...walk(join(SRC, "kernel"))]) {
    if (forbidden.test(readFileSync(file, "utf8"))) offenders.push(rel(file));
  }
  assert.deepEqual(
    offenders,
    [],
    `Model / kernel 依赖了上层目录：\n${offenders.join("\n")}\n` +
    "core 是被依赖方；需要共用时把实现下沉到 core，而不是反向引用。",
  );
});

test("规则3：board 子模块不引用入口 index", () => {
  /*
   * 子域按业务分了子目录，入口文件与各子域 index 都可能被反向引用。
   * 子模块一旦引用入口，入口再装载子模块便形成环；共用部分应下沉至同级模块。
   */
  const dirs = [join(SRC, "service", "board"), join(SRC, "api", "board")];
  const offenders = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of walk(dir)) {
      const specs = importSpecs(readFileSync(file, "utf8"));
      if (specs.some((s) => /(?:^|\/)index$/.test(s))) offenders.push(rel(file));
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `board 子模块反向引用了入口：\n${offenders.join("\n")}\n` +
    "会形成循环依赖。共用部分下沉到 sources / logs / stats 等下层模块。",
  );
});

test("规则4：基线条目数量受控", () => {
  const known = baseline();
  const entries = Object.keys(known).length;
  assert.ok(
    entries <= BASELINE_MAX_ENTRIES,
    `基线条目 ${entries} 个，上限 ${BASELINE_MAX_ENTRIES}。新增超标文件应当拆开，而不是继续登记。`,
  );
});

test("规则5：基线记录只减不增", () => {
  const known = baseline();
  const regressed = [];
  for (const [file, cap] of Object.entries(known)) {
    const full = join(PKG, file);
    if (!existsSync(full)) continue;
    const lines = readFileSync(full, "utf8").split("\n").length;
    if (lines > cap) regressed.push(`${file}: ${lines} > ${cap}`);
  }
  assert.deepEqual(
    regressed,
    [],
    `已拆分的文件行数又回升：\n${regressed.join("\n")}\n请把新增逻辑放到独立模块。`,
  );
});

test("规则6：board 子模块用 __dirname 上跳到 dist 的层数足够", () => {
  /*
   * 产物在 dist/service/board/，根目录文件上跳两级到 dist，子目录文件按目录深度再加。
   * 少跳一级会落到 dist/service/，找前端产物与 CLI 入口都会失败。
   */
  const dirs = [join(SRC, "service", "board"), join(SRC, "api", "board")];
  const offenders = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of walk(dir)) {
      const relPath = rel(file);
      const depth = relPath.replace(/^src\/(?:service|api)\/board\//, "").split("/").length - 1;
      const need = 2 + depth;
      for (const m of readFileSync(file, "utf8").matchAll(/join\(__dirname((?:,\s*"\.\.")+)/g)) {
        const jumps = (m[1].match(/\.\./g) ?? []).length;
        if (jumps < need) {
          offenders.push(`${relPath}: 上跳 ${jumps} 级，需要 ${need} 级`);
        }
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `board 子模块用 __dirname 上跳的层数不足：\n${offenders.join("\n")}\n` +
    "到 dist 的层数是 2 加上子目录深度。",
  );
});

test("规则7：建单写盘只有一个入口", () => {
  /*
   * 建单曾在 11 处各写一遍“组装字段 + appendDispatch + 同步任务池”：
   * 新增一个字段（例如分组 `group`）要改 10 处，漏一处便会导致重派后树边或分组丢失。
   * 现集中于 `model/dispatch/NewDispatchModel.ts`，其余模块不得直接写记录。
   *
   * 例外只有两个：
   *   - `core/dispatch/state.ts` 是 `appendDispatch` 的定义处（派单状态唯一写入口）；
   *   - `supervisor/context/reloadCompare.ts` 的复验单不投影任务池（它是核对动作，不是待办），
   *     通过 `composeDispatch` 组装后直接落盘。
   */
  const allowed = new Set([
    "src/model/dispatch/DispatchWriteModel.ts",
    "src/model/dispatch/NewDispatchModel.ts",
    "src/service/context/ReloadCompareService.ts",
  ]);
  const offenders = [];
  for (const file of walk(SRC)) {
    const relPath = rel(file);
    if (allowed.has(relPath)) continue;
    if (/\bappendDispatch\s*\(/.test(readFileSync(file, "utf8"))) offenders.push(relPath);
  }
  assert.deepEqual(
    offenders,
    [],
    `建单写盘绕过了唯一入口：\n${offenders.join("\n")}\n` +
    "请改用 core/dispatch/newDispatch.ts 的 composeDispatch / deriveDispatch + commitDispatch。",
  );
});

test("规则8：消息方向只有一个判定入口", () => {
  /*
   * 方向段曾在多处各自写死：对话路由的线程分支写死 `U2W`、监工分支按 `via` 字符串判，
   * 工作进程回复用户又依事件名记为 `S2U`（应为 `W2U`），同一条会话里出现两种发送方共用一个方向。
   *
   * 现只允许 `model/message/MsgIdModel.ts` 出现双向方向字面量（类型与参与方映射），
   * 其余模块取 `directionOf` 及其两个具名入口 `userMsgDirectionOf` / `replyDirectionOf`，
   * 对话路由的承接方由 `board/chatDirection.ts` 判定。
   */
  const allowed = new Set(["src/model/message/MsgIdModel.ts"]);
  const offenders = [];
  for (const file of walk(SRC)) {
    const relPath = rel(file);
    if (allowed.has(relPath)) continue;
    if (/["'](?:U2W|U2S|W2S|S2W|S2U|W2U)["']/.test(readFileSync(file, "utf8"))) offenders.push(relPath);
  }
  assert.deepEqual(
    offenders,
    [],
    `方向段被写死在多个地方：\n${offenders.join("\n")}\n` +
    "请改用 model/message/MsgIdModel.ts 的 directionOf；用户消息取 userMsgDirectionOf，回复用户取 replyDirectionOf。",
  );
});

test("规则9：消息身份不手拼过程块 id", () => {
  /*
   * 过程块（思考、工具、输出分块、引擎日志）不是消息，不应有消息编号。
   * 较早这些块直接写 `id: `${worker.id}#think-0``，前端将此 id 作为引用编号显示，
   * 引用框中便出现 `#19-P3#think-0`、`#19-P4#16`，引用出去后无法回查原文。
   *
   * 现统一由 `IdentityService` 发过程号与块号，形态是 `任务号-proc-时间戳[-序号]-段-块键`，
   * 界面据此不显示编号。
   */
  const dirs = [join(SRC, "service", "board"), join(SRC, "api", "board")];
  const offenders = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of walk(dir)) {
      if (/id:\s*`[^`]*\}#/.test(readFileSync(file, "utf8"))) offenders.push(rel(file));
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `消息身份在手拼过程块 id：\n${offenders.join("\n")}\n` +
    "请改用 IdentityService 的 procNo()/blockId()；过程块在 ThreadMessage 上标 view: true。",
  );
});

/*
 * 以下四条按 reports/2026-11-26-impl-u7-guard-design.md 落地：
 * 规则 10 分层依赖、规则 11 响应唯一出口、规则 12（12A/12B）错误消息提取唯一入口、
 * 规则 13 错误文案唯一。判定只读源码，命中项逐条登记在 structure.whitelist.json。
 */

/** 规则10 的层映射：kernel 只有三个文件；`model/` 其余路径算 Model。 */
/** kernel 是叶子层：整目录都算内核，内部互相引用不算越界。 */
const isKernel = (p) => p.startsWith("src/kernel/");
/** 看板入口三个文件按路径识别；cli 与 routes 整目录算 API。 */
const API_FILE = new Set([
  "src/api/board/BoardHttp.ts",
  "src/api/board/BoardAuth.ts",
  "src/api/board/BoardServer.ts",
]);
const isApi = (p) =>
  API_FILE.has(p) ||
  p.startsWith("src/api/cli/") ||
  p.startsWith("src/api/board/routes/");
const isService = (p) => p.startsWith("src/service/") && !isApi(p);
const isAdapter = (p) => p.startsWith("src/adapter/agent/") || p.startsWith("src/adapter/install/");

/** 10a kernel 引内部、10c Service 引 API、10d 适配层引 Service / API。 */
function layeringHits(file) {
  const out = [];
  const text = readFileSync(join(PKG, file), "utf8");
  for (const spec of importSpecs(text)) {
    if (isKernel(file) && !spec.startsWith("node:")) {
      const to = spec.startsWith(".") ? targetOf(file, spec) : spec;
      if (!isKernel(to)) out.push(`${file} -> ${to}`);
    }
    if (!spec.startsWith(".")) continue;
    const to = targetOf(file, spec);
    if (isService(file) && isApi(to)) out.push(`${file} -> ${to}`);
    if (isAdapter(file) && (isService(to) || isApi(to))) out.push(`${file} -> ${to}`);
  }
  return out;
}

test("规则10：分层依赖单向", () => {
  /*
   * 允许方向：API → Service / Model / kernel，Service → Model / kernel，Model → kernel，
   * 适配层 → Model / kernel。只判四条否定面；core → 上层由规则 2 判，不重复报。
   * 白名单粒度是“来源 -> 目标”的边：同一文件新增第二个越界目标仍会失败。
   */
  const {cap = 0, entries = []} = whitelist().layering ?? {};
  assertEntries("规则10", entries, (e) => e.edge);
  const allow = new Set(entries.map((e) => e.edge));
  const hits = walk(SRC).map(rel).flatMap(layeringHits);
  const offenders = hits.filter((edge) => !allow.has(edge));
  assert.deepEqual(
    offenders,
    [],
    `依赖方向越界：\n${offenders.join("\n")}\n` +
    "请按基础稿 §3.2 改方向；core → 上层的判定见规则 2。",
  );
  assert.equal(entries.length, cap, `规则10 白名单条目 ${entries.length} 条，cap ${cap}：cap 必须等于实测条目数`);
  assert.equal(
    hits.length,
    cap,
    `规则10 实测 ${hits.length} 条，cap ${cap}：命中减少时要同步下调 cap（cap 只降不升）。`,
  );
});

const RES_USE = /\bctx\.res\b/;

test("规则11：响应唯一出口", () => {
  /*
   * 后端唯一入口是 board/http.ts。routes/ 内出现 ctx.res（写头、写体、挂事件都算）
   * 即绕过了 sendJson / sendError / sendRawJson / openSse / sendBytes。
   * 白名单按“文件 + 处数”登记，行号会漂移，处数不会无缘无故增加。
   */
  const {cap = 0, entries = []} = whitelist().response ?? {};
  assertEntries("规则11", entries, (e) => e.file);
  const allowed = new Map(entries.map((e) => [e.file, e.count]));
  const hits = new Map();
  for (const file of walk(join(SRC, "api", "board", "routes"))) {
    const p = rel(file);
    const n = readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => RES_USE.test(line)).length;
    if (n) hits.set(p, n);
  }
  const offenders = [...hits]
    .filter(([p, n]) => (allowed.get(p) ?? 0) < n)
    .map(([p, n]) => `${p}: ${n} 处，允许 ${allowed.get(p) ?? 0}`);
  assert.deepEqual(
    offenders,
    [],
    `路由直接写响应：\n${offenders.join("\n")}\n` +
    "请改用 board/http.ts 的 sendJson / sendError / sendRawJson / openSse / sendBytes。",
  );
  const total = [...hits.values()].reduce((a, b) => a + b, 0);
  assert.equal(total, cap, `规则11 实测 ${total} 处，cap ${cap}：命中减少时要同步下调 cap`);
  assert.equal(entries.length, hits.size, `规则11 白名单 ${entries.length} 个文件，实测 ${hits.size} 个：清零的文件要从白名单删除`);
});

/** “`instanceof Error` 之后同一语句内取 `.message`”；不跨行、不跨分号。 */
const ERR_EXTRACT = /instanceof\s+Error[^\n;]{0,80}\.message/;

/** 12A 扫 routes/、12B 扫全 src；两段分开，routes 清零后仍能看出 install/ 那层退步。 */
function errTextHits(root) {
  const hits = new Map();
  for (const file of walk(root)) {
    const p = rel(file);
    const n = readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => ERR_EXTRACT.test(line)).length;
    if (n) hits.set(p, n);
  }
  return hits;
}

function assertErrText(label, section, root) {
  const {cap = 0, entries = []} = section ?? {};
  assertEntries(label, entries, (e) => e.file);
  const allowed = new Map(entries.map((e) => [e.file, e.count]));
  const hits = errTextHits(root);
  const offenders = [...hits]
    .filter(([p, n]) => (allowed.get(p) ?? 0) < n)
    .map(([p, n]) => `${p}: ${n} 处，允许 ${allowed.get(p) ?? 0}`);
  assert.deepEqual(
    offenders,
    [],
    `${label}：错误消息被就地提取：\n${offenders.join("\n")}\n请改用 core/text.ts 的 errText(err)。`,
  );
  const total = [...hits.values()].reduce((a, b) => a + b, 0);
  assert.equal(total, cap, `${label} 实测 ${total} 处，cap ${cap}：命中减少时要同步下调 cap`);
  assert.equal(entries.length, hits.size, `${label} 白名单 ${entries.length} 个文件，实测 ${hits.size} 个：清零的文件要从白名单删除`);
}

test("规则12：错误消息提取使用 errText（routes）", () => {
  assertErrText("规则12A", whitelist().errText?.routes, join(SRC, "api", "board", "routes"));
});

test("规则12B：错误消息提取使用 errText（全 src）", () => {
  assertErrText("规则12B", whitelist().errText?.src, SRC);
});

const LIT = /["']([^"'\n]*[\u4e00-\u9fff][^"'\n]*)["']/g;
const SEND_LIT = /sendError\(\s*ctx\s*,\s*["']([^"'\n]+)["']/g;
const NEW_ERR_LIT = /new\s+Error\(\s*["']([^"'\n]+)["']/g;
/** 短于 6 个字符的多为句子片段，抽取只会制造噪声。 */
const MIN_COPY = 6;

/** 三类来源：sendError 首参、new Error 实参、文案常量区（RECEIPTS / *_TEXT）的汉字字面量。 */
function copyTexts(text) {
  const out = [...text.matchAll(SEND_LIT), ...text.matchAll(NEW_ERR_LIT)].map((m) => m[1]);
  if (/RECEIPTS|_TEXT\b/.test(text)) out.push(...[...text.matchAll(LIT)].map((m) => m[1]));
  return out.filter((s) => [...s].length >= MIN_COPY);
}

test("规则13：错误文案唯一", () => {
  /*
   * 同一句错误文案出现在 ≥2 个文件即命中：应收进回执文案表（loop/actions/receipts.ts）
   * 或 http.ts 的方法校验。同文件内多处不计（属文案与判定耦合，由回执表上收解决）。
   * 白名单按“文案 + 文件数”登记，第三个文件出现即失败。
   */
  const {cap = 0, entries = []} = whitelist().copy ?? {};
  assertEntries("规则13", entries, (e) => e.text);
  const allowed = new Map(entries.map((e) => [e.text, e.files]));
  const byText = new Map();
  for (const file of walk(SRC)) {
    const p = rel(file);
    for (const s of copyTexts(readFileSync(file, "utf8"))) {
      if (!byText.has(s)) byText.set(s, new Set());
      byText.get(s).add(p);
    }
  }
  const dup = [...byText].filter(([, files]) => files.size > 1);
  const offenders = dup
    .filter(([s, files]) => (allowed.get(s) ?? 0) < files.size)
    .map(([s, files]) => `${s}（${files.size} 个文件：${[...files].join("、")}）`);
  assert.deepEqual(
    offenders,
    [],
    `错误文案在多处各写一份：\n${offenders.join("\n")}\n` +
    "请收进答复文案表（loop/actions/receipts.ts）或 http.ts 的方法校验文案。",
  );
  assert.equal(dup.length, cap, `规则13 实测重复 ${dup.length} 条，cap ${cap}：命中减少时要同步下调 cap`);
  assert.equal(entries.length, dup.length, `规则13 白名单 ${entries.length} 条，实测重复 ${dup.length} 条：消除的文案要从白名单删除`);
});

test("规则14：重载四文件的依赖方向是单向的", () => {
  /*
   * 重载拆成“契约解析 / 需求比对 / 违规检测”三段 + 入口四个文件：
   * `reloadContract` 是叶子；`reloadCompare` / `reloadGuard` 只依赖契约解析；入口可依赖三者。
   * 反向引用会使入口与三段形成环，重载顺序便无法仅在一处维护。
   */
  const dir = join(SRC, "service", "context");
  const forbidden = {
    "reloadContract.ts": ["reload", "reloadCompare", "reloadGuard"],
    "reloadCompare.ts": ["reload", "reloadGuard"],
    "reloadGuard.ts": ["reload", "reloadCompare"],
  };
  const offenders = [];
  for (const [name, banned] of Object.entries(forbidden)) {
    const file = join(dir, name);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    for (const target of banned) {
      if (text.includes(`from "./${target}"`)) offenders.push(`${name} -> ${target}.ts`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `重载模块出现了反向依赖：\n${offenders.join("\n")}\n` +
    "依赖方向是 reloadContract ← reloadCompare / reloadGuard ← reload.ts，反向引用会成环。",
  );
});

test("规则15：派单记录整表写只有一处", () => {
  /*
   * 派单状态曾在 23 处各读一次全量、改内存、整份写回：看板、hook、监工同时写时，
   * 后写者会覆盖先写者。现在整表写只在 `core/record/DispatchModel.ts`
   * 的四个原语里发生，状态语义在 `core/dispatch/state.ts` 的命名意图里；
   * 其余文件若再出现整表写入，即说明又形成一条旁路。
   */
  const allowed = new Set(["src/model/record/DispatchModel.ts"]);
  const offenders = [];
  for (const file of walk(SRC)) {
    const relPath = rel(file);
    if (allowed.has(relPath)) continue;
    const text = readFileSync(file, "utf8");
    if (/writeJsonl\(dispatchPath|appendJsonl\(dispatchPath/.test(text)) offenders.push(relPath);
  }
  assert.deepEqual(
    offenders,
    [],
    `派单记录被多处整表写：\n${offenders.join("\n")}\n` +
    "请改用 core/record/DispatchModel.ts 的 mutateRow / mutateRows / appendRow，状态迁移用 core/dispatch/state.ts 的命名意图。",
  );
});

/** 直接读写文件。`node:fs/promises` 同样算。 */
const FS_IMPORT = /\bfrom\s+"node:fs(?:\/promises)?"/;

test("规则16：Service 不直接读写文件，统一经 Model", () => {
  /*
   * Model 是唯一持有文件路径与锁的一层。Service 直接读盘会让“一次业务动作读哪些记录、
   * 按什么顺序写”散到各处，也让缓存失效与并发写入无法集中判断。
   * 白名单按文件登记，随模块迁移逐条删除；只减不增。
   */
  const {cap = 0, entries = []} = whitelist().serviceFs ?? {};
  assertEntries("规则16", entries, (e) => e.file);
  const allowed = new Set(entries.map((e) => e.file));
  const hits = walk(join(SRC, "service"))
    .map(rel)
    .filter((file) => FS_IMPORT.test(readFileSync(join(PKG, file), "utf8")));
  const offenders = hits.filter((file) => !allowed.has(file));
  assert.deepEqual(
    offenders,
    [],
    `Service 直接读写了文件：\n${offenders.join("\n")}\n` +
    "请把读写下沉到 model/record 的语义函数，Service 只编排调用顺序。",
  );
  assert.equal(entries.length, cap, `规则16 白名单条目 ${entries.length} 条，cap ${cap}`);
  assert.equal(hits.length, cap, `规则16 实测 ${hits.length} 条，cap ${cap}：清理后要同步下调 cap。`);
});

/** 反向引用适配层实现。 */
const ADAPTER_IMPORT = /from\s+"(?:\.\.\/)+adapter\//;

test("规则17：看板 API 不直接引用适配层", () => {
  /*
   * 宿主差异由 adapter 暴露给 Service，路由不应该知道当前是哪个宿主。
   * 现有三处（对话、命令、文件）在 M6–M9 改为经 Service 取。
   */
  const {cap = 0, entries = []} = whitelist().apiBoardAdapter ?? {};
  assertEntries("规则17", entries, (e) => e.file);
  const allowed = new Set(entries.map((e) => e.file));
  const hits = walk(join(SRC, "api", "board"))
    .map(rel)
    .filter((file) => ADAPTER_IMPORT.test(readFileSync(join(PKG, file), "utf8")));
  const offenders = hits.filter((file) => !allowed.has(file));
  assert.deepEqual(
    offenders,
    [],
    `看板 API 直接引用了适配层：\n${offenders.join("\n")}\n` +
    "宿主信息应经 Service 注入，路由只处理请求与响应。",
  );
  assert.equal(entries.length, cap, `规则17 白名单条目 ${entries.length} 条，cap ${cap}`);
  assert.equal(hits.length, cap, `规则17 实测 ${hits.length} 条，cap ${cap}：清理后要同步下调 cap。`);
});

/** 出站 HTTP 调用。 */
const OUTBOUND_HTTP = /\bfetch\s*\(|from\s+"node:https?"/;

test("规则18：Model 不发出站 HTTP 请求", () => {
  /*
   * Model 只做记录、类型与纯变换。HTTP 客户端属于入口侧：看板唤醒归 api/board，
   * 通道请求归 Service。白名单两条在 M2-5 处理。
   */
  const {cap = 0, entries = []} = whitelist().modelHttp ?? {};
  assertEntries("规则18", entries, (e) => e.file);
  const allowed = new Set(entries.map((e) => e.file));
  const hits = walk(join(SRC, "model"))
    .map(rel)
    .filter((file) => OUTBOUND_HTTP.test(readFileSync(join(PKG, file), "utf8")));
  const offenders = hits.filter((file) => !allowed.has(file));
  assert.deepEqual(
    offenders,
    [],
    `Model 发出了 HTTP 请求：\n${offenders.join("\n")}\n` +
    "出站调用移到 api/board/client.ts 或 service 的通道模块。",
  );
  assert.equal(entries.length, cap, `规则18 白名单条目 ${entries.length} 条，cap ${cap}`);
  assert.equal(hits.length, cap, `规则18 实测 ${hits.length} 条，cap ${cap}：清理后要同步下调 cap。`);
});

/** 派单记录的整表写原语。 */
const DISPATCH_WRITE_IMPORT = /\bDispatchModel\.of\(\)\.(?:mutateRow|mutateRows)\(/;

test("规则19：mutateRow / mutateRows 只在 record 内部引用", () => {
  /*
   * 整表写入之所以安全，是因为所有写入均在 `record/DispatchModel.ts` 的锁内完成（规则 15）。
   * 调用点一旦分散到其他层，便会有人绕开 record 的语义函数各自推断状态迁移，锁虽在，
   * 状态判断却分叉了。record 之外现有五处都是派单树与评审的改写，随 M2 集中到
   * record 的命名意图后逐条删除。
   */
  const {cap = 0, entries = []} = whitelist().mutateRowsBoundary ?? {};
  assertEntries("规则19", entries, (e) => e.file);
  const allowed = new Set(entries.map((e) => e.file));
  const hits = walk(SRC)
    .map(rel)
    .filter((file) => DISPATCH_WRITE_IMPORT.test(readFileSync(join(PKG, file), "utf8")))
    .filter((file) => !file.startsWith("src/model/record/"));
  const offenders = hits.filter((file) => !allowed.has(file));
  assert.deepEqual(
    offenders,
    [],
    `record 之外直接调用整表写：\n${offenders.join("\n")}\n` +
    "请在 model/record 里补一个语义函数（如 closeDispatch），调用方只表达意图。",
  );
  assert.equal(entries.length, cap, `规则19 白名单条目 ${entries.length} 条，cap ${cap}`);
  assert.equal(hits.length, cap, `规则19 实测 ${hits.length} 条，cap ${cap}：清理后要同步下调 cap。`);
});

/** 前端直连网络的写法。仅 `web/src/api/client.js` 允许出现：超时、错误信封、鉴权头都在那里集中处理。 */
const RAW_REQUEST = /\bfetch\s*\(|new\s+XMLHttpRequest\b/;

test("规则20：前端请求只使用 api/client", () => {
  /*
   * 各组件自行 `fetch` 时会各自处理超时与错误信封：有的静默、有的将 HTML 当作 JSON 解析，
   * 断网时的提示各不相同。附件上传曾经如此，改成只经 client 后重试与文案才有统一入口。
   * 静态资源（`web/public`、构建产物）不在扫描范围。
   */
  const WEB = join(PKG, "web", "src");
  const CLIENT = join(PKG, "web", "src", "api", "client.js");
  const offenders = [];
  const visit = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        visit(full);
        continue;
      }
      if (!/\.(?:js|vue)$/.test(name) || full === CLIENT) continue;
      if (RAW_REQUEST.test(readFileSync(full, "utf8"))) offenders.push(rel(full));
    }
  };
  visit(WEB);
  assert.deepEqual(
    offenders,
    [],
    `前端绕开 api/client 直接发请求：\n${offenders.join("\n")}\n` +
    "请用 web/src/api/client.js 的 get / post，超时与错误信封在那里统一处理。",
  );
});

/**
 * 规则21：domain 内部按位置守边界。
 *
 * 每个概念一个目录，文件名决定其职责：`*Rules` / `*Types` 为纯规则与类型，不得触碰文件与进程；
 * `*Store` 是该域唯一允许直接读写文件的位置；`*View` 仅做投影，不得绕过用例直接读取 Store。
 * 判据仅看 import，不察命名习惯；新目录中无豁免，违规即失败。
 */
test("规则21：domain 内按位置守边界", () => {
  const dir = join(SRC, "domain");
  if (!existsSync(dir)) return;
  const fsLike = new Set(["node:fs", "node:fs/promises", "node:child_process"]);
  const offenders = [];
  for (const file of walk(dir)) {
    const relPath = rel(file);
    const specs = importSpecs(readFileSync(file, "utf8"));
    const isPure = /(?:Rules|Types)\.ts$/.test(relPath);
    const isView = /View\.ts$/.test(relPath);
    if (isPure) {
      if (specs.some((s) => fsLike.has(s))) offenders.push(`${relPath}: 规则层引用了文件或进程能力`);
      if (specs.some((s) => /Store$/.test(s))) offenders.push(`${relPath}: 规则层引用了 Store`);
    }
    if (isView && specs.some((s) => /Store$/.test(s))) offenders.push(`${relPath}: 视图层直接引用了 Store`);
  }
  assert.deepEqual(
    offenders,
    [],
    `domain 的位置边界被打破：\n${offenders.join("\n")}\n` +
    "Rules/Types 只放纯规则与类型，Store 是唯一读写文件的位置，View 经用例取数。",
  );
});

/**
 * 规则22：遗留目录文件数只减不增。
 *
 * 新代码一律进 `src/domain/`；`src/model` 与 `src/service` 作为遗留区只许搬出。
 * 此处仅守一个数字，不登记文件清单：搬走文件时同步下调，数字上涨说明又有代码写入旧结构。
 */
test("规则22：遗留目录文件数只减不增", () => {
  const LEGACY_MAX = 311;
  const count = walk(join(SRC, "model")).length + walk(join(SRC, "service")).length;
  assert.ok(
    count <= LEGACY_MAX,
    `遗留目录共 ${count} 个文件，上限 ${LEGACY_MAX}：新代码请放进 src/domain/，搬走文件时同步下调此数。`,
  );
});
