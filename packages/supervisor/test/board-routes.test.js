/**
 * 路由表与分发前置：`board/http.ts` 的 `boardRoutes` / `handleBoardRequest`。
 *
 * 结构断言读表本身（37 条、精确匹配、仅本机与体档集合），鉴权顺序用替身上下文逐
 * 步核对失败返回；端到端用例起真实端口，核对匹配兼容与统一信封。
 */

const test = require("node:test");
const assert = require("node:assert");
const {EventEmitter} = require("node:events");
const {mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {BoardServer} = require("../dist/api/board/BoardServer.js");
const {BODY_LIMIT} = require("../dist/api/board/routeDef.js");
const {BoardHttp} = require("../dist/api/board/BoardHttp.js");
const {BoardAuth} = require("../dist/api/board/BoardAuth.js");
const KEY = "board-routes-test-key";

/* ---------- 替身上下文：只提供分发前置会读到的字段 ---------- */

function fakeReq({url = "/", method = "GET", headers = {}, remote = "127.0.0.1"} = {}) {
  const req = new EventEmitter();
  req.url = url;
  req.method = method;
  req.headers = headers;
  req.socket = {remoteAddress: remote};
  req.resume = () => {
  };
  req.destroy = () => {
  };
  return req;
}

function fakeRes() {
  const res = new EventEmitter();
  res.status = 0;
  res.headers = {};
  res.body = "";
  res.ended = false;
  res.headersSent = false;
  res.writeHead = (code, headers) => {
    res.status = code;
    res.headers = headers ?? {};
    res.headersSent = true;
  };
  res.end = (body) => {
    if (body !== undefined) res.body = String(body);
    res.ended = true;
  };
  res.getHeader = () => undefined;
  return res;
}

/** 一条最少可用的请求上下文；handler 由调用方给定的路由表决定。 */
function ctxOf(opts, url) {
  const req = fakeReq({...opts, url});
  const res = fakeRes();
  return {
    ctx: {
      req, res, url, opts: {root: PKG}, cachedView: Object.assign(() => {
      }, {
        clear: () => {
        }
      })
    },
    req,
    res,
  };
}

/** 表驱动用的最小路由集：只覆盖鉴权判定需要的形态。 */
function fixtureTable(calls = []) {
  try {
    BoardAuth.of().configureBoardAuth(KEY, false);
  } catch {
  }
  return [
    {path: "/api/open", exact: true, method: "GET", handler: () => calls.push("open")},
    {path: "/api/local", exact: true, method: "POST", localOnly: "all", handler: () => calls.push("local")},
    {path: "/api/write", exact: true, method: "GET|POST", localOnly: "write", handler: () => calls.push("write")},
    {path: "/stream", exact: true, method: "GET", handler: () => calls.push("stream")},
    {path: "/api/attachment", exact: true, method: "GET", handler: () => calls.push("image")},
  ];
}

const deps = {
  stream: () => {
  }, onWrite: () => {
  }
};
const BOARD_HEADERS = {"x-capitalist-client": "board"};

/* ---------- T1 结构：表本身 ---------- */

test("路由表：37 条、路径唯一、除历史详情外全部精确匹配", () => {
  const routes = BoardHttp.of().boardRoutes(deps);
  assert.equal(routes.length, 37, "条目数与路由约定一致");
  const paths = routes.map((r) => r.path);
  assert.equal(new Set(paths).size, paths.length, "path 不允许重复");
  for (const r of routes) {
    assert.ok(r.path.startsWith("/"), `${r.path} 以 / 开头`);
    assert.equal(r.path.includes("?"), false, `${r.path} 不含查询串`);
    const dynamic = r.path.includes(":");
    assert.equal(r.exact, !dynamic, `${r.path} 的匹配方式与是否为动态路由不一致`);
    if (dynamic) assert.match(r.path, /^\/api\/history\/:lane\/:gen$/, "目前只允许历史详情动态匹配");
  }
});

test("路由表：仅本机 16 条，准入取值与约定一致", () => {
  const got = BoardHttp.of().boardRoutes(deps)
    .filter((r) => r.localOnly)
    .map((r) => `${r.path}=${r.localOnly}`)
    .sort();
  const want = [
    "/api/asks=all",
    "/api/asks/decision=all",
    "/api/asks/dismiss=all",
    "/api/capitalist-chat=all",
    "/api/capitalist-command=all",
    "/api/command=all",
    "/api/confirm-dispatch=all",
    "/api/ctx-window=all",
    "/api/fs-list=all",
    "/api/guard/decision=all",
    "/api/guard/history=all",
    "/api/guard=all",
    "/api/memory=write",
    "/api/mq=all",
    "/api/unhandled=write",
    "/api/upload=all",
  ].sort();
  assert.deepEqual(got, want);
});

test("路由表：体档 11 条，数值取自 BODY_LIMIT 四档", () => {
  const got = BoardHttp.of().boardRoutes(deps)
    .filter((r) => r.body)
    .map((r) => `${r.path}=${r.body}`)
    .sort();
  const want = [
    "/api/asks/decision=prose",
    "/api/asks/dismiss=prose",
    "/api/capitalist-chat=prose",
    "/api/capitalist-command=control",
    "/api/command=command",
    "/api/confirm-dispatch=control",
    "/api/ctx-window=control",
    "/api/guard/decision=prose",
    "/api/memory=prose",
    "/api/unhandled=control",
    "/api/upload=upload",
  ].sort();
  assert.deepEqual(got, want);
  for (const tier of want.map((x) => x.split("=")[1])) {
    assert.equal(typeof BODY_LIMIT[tier], "number", `${tier} 是四档之一`);
  }
  const empty = BoardHttp.of().boardRoutes(deps).filter((r) => r.empty);
  assert.deepEqual(empty.map((r) => `${r.path}=${r.empty}`).sort(), ["/api/asks/decision=reject", "/api/asks/dismiss=reject", "/api/guard/decision=reject"].sort());
});

test("源码：处理器不再自判来源与读体，装配文件无地址分支", () => {
  const routesDir = join(PKG, "src/api/board/routes");
  const walk = (dir) =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : [full];
    });
  for (const file of walk(routesDir)) {
    const text = readFileSync(file, "utf8");
    assert.equal(text.includes("isLoopback"), false, `${file} 不再出现 isLoopback`);
    assert.equal(text.includes("readJsonBody"), false, `${file} 不再出现 readJsonBody`);
  }
  const index = readFileSync(join(PKG, "src/api/board/BoardServer.ts"), "utf8");
  assert.equal(index.includes("url ==="), false, "BoardServer.ts 不再有 url === 分支");
  assert.equal(index.includes("url.startsWith"), false, "BoardServer.ts 不再有 url.startsWith 分支");
});

/* ---------- T2 五步鉴权：每步一条用例 ---------- */

test("第 1 步 回环或同源：非回环拒仅本机接口，跨源拒同源，写开放接口放行读", async () => {
  const calls = [];
  const routes = fixtureTable(calls);

  const far = ctxOf({method: "POST", remote: "192.0.2.10", headers: BOARD_HEADERS}, "/api/local");
  await assert.rejects(
    BoardHttp.of().handleBoardRequest(far.ctx, routes, deps),
    (e) => e.code === "not_local" && e.message === "接口只接受本机回环地址",
  );

  const cross = ctxOf(
    {method: "GET", headers: {...BOARD_HEADERS, origin: "http://evil.example", host: "127.0.0.1:7788"}},
    "/api/open",
  );
  await assert.rejects(
    BoardHttp.of().handleBoardRequest(cross.ctx, routes, deps),
    (e) => e.code === "not_local" && e.message === "来源不匹配",
  );

  const readFar = ctxOf({method: "GET", remote: "192.0.2.10", headers: BOARD_HEADERS}, "/api/write");
  assert.equal(await BoardHttp.of().handleBoardRequest(readFar.ctx, routes, deps), true, "写开放接口的远端 GET 放行");
  assert.deepEqual(calls, ["write"]);
});

test("第 2 步 访问 key：安全模式下 401 JSON / 401 HTML / 302 换 cookie，且晚于同源判定", async () => {
  const calls = [];
  const routes = fixtureTable(calls);
  BoardAuth.of().configureBoardAuth(KEY, true);
  try {
    const data = ctxOf({headers: BOARD_HEADERS}, "/api/open");
    assert.equal(await BoardHttp.of().handleBoardRequest(data.ctx, routes, deps), true);
    assert.equal(data.res.status, 401);
    assert.match(String(data.res.headers["content-type"]), /application\/json/);

    const page = ctxOf({}, "/");
    assert.equal(await BoardHttp.of().handleBoardRequest(page.ctx, routes, deps), true);
    assert.equal(page.res.status, 401);
    assert.match(String(page.res.headers["content-type"]), /text\/html/);

    const good = ctxOf({}, `/?key=${KEY}`);
    assert.equal(await BoardHttp.of().handleBoardRequest(good.ctx, routes, deps), true);
    assert.equal(good.res.status, 302);
    assert.equal(good.res.headers.location, "/");
    assert.match(String(good.res.headers["set-cookie"]), /HttpOnly; SameSite=Lax/);

    const bad = ctxOf({}, "/?key=wrong");
    assert.equal(await BoardHttp.of().handleBoardRequest(bad.ctx, routes, deps), true);
    assert.equal(bad.res.status, 401);

    const crossNoKey = ctxOf({headers: {origin: "http://evil.example", host: "127.0.0.1:7788"}}, "/api/open");
    await assert.rejects(
      BoardHttp.of().handleBoardRequest(crossNoKey.ctx, routes, deps),
      (e) => e.code === "not_local",
      "跨源且无 key：先同源后 key，回 403 而不是 401",
    );

    const cookie = ctxOf({headers: {...BOARD_HEADERS, cookie: `supervisor_board_key=${KEY}`}}, "/api/open");
    assert.equal(await BoardHttp.of().handleBoardRequest(cookie.ctx, routes, deps), true);
    assert.deepEqual(calls, ["open"]);
  } finally {
    BoardAuth.of().configureBoardAuth(KEY, false);
  }
});

test("第 3 步 客户端标识：数据接口缺头 403，/stream 与图片 GET 例外", async () => {
  const calls = [];
  const routes = fixtureTable(calls);
  BoardAuth.of().configureBoardAuth(KEY, false);

  const bare = ctxOf({}, "/api/open");
  await assert.rejects(
    BoardHttp.of().handleBoardRequest(bare.ctx, routes, deps),
    (e) => e.code === "not_local" && e.message === "缺少客户端标识头 x-capitalist-client",
  );

  const stream = ctxOf({}, "/stream");
  assert.equal(await BoardHttp.of().handleBoardRequest(stream.ctx, routes, deps), true);
  assert.equal(await BoardHttp.of().handleBoardRequest(ctxOf({}, "/api/attachment").ctx, routes, deps), true);
  assert.deepEqual(calls, ["stream", "image"]);

  const page = ctxOf({}, "/nope");
  assert.equal(await BoardHttp.of().handleBoardRequest(page.ctx, routes, deps), false, "非数据路径不要求标识头");
});

test("第 4 步 方法：405 带 allow 与三段文案，且晚于标识头判定", async () => {
  const calls = [];
  const routes = fixtureTable(calls);
  BoardAuth.of().configureBoardAuth(KEY, false);

  const postOnly = ctxOf({method: "GET", headers: BOARD_HEADERS}, "/api/local");
  await assert.rejects(
    BoardHttp.of().handleBoardRequest(postOnly.ctx, routes, deps),
    (e) => e.code === "method_not_allowed" && e.message === "只接受 POST" && e.headers.allow === "POST",
  );

  const getOnly = ctxOf({method: "POST", headers: BOARD_HEADERS}, "/api/open");
  await assert.rejects(
    BoardHttp.of().handleBoardRequest(getOnly.ctx, routes, deps),
    (e) => e.code === "method_not_allowed" && e.message === "只支持 GET" && e.headers.allow === "GET",
  );

  const both = ctxOf({method: "PUT", headers: BOARD_HEADERS}, "/api/write");
  await assert.rejects(
    BoardHttp.of().handleBoardRequest(both.ctx, routes, deps),
    (e) =>
      e.code === "method_not_allowed" &&
      e.message === "只接受 GET / POST" &&
      e.headers.allow === "GET, POST",
  );

  const noHeader = ctxOf({method: "POST"}, "/api/open");
  await assert.rejects(
    BoardHttp.of().handleBoardRequest(noHeader.ctx, routes, deps),
    (e) => e.code === "not_local",
    "缺标识头先于方法判定",
  );

  const farPut = ctxOf({method: "PUT", remote: "192.0.2.10", headers: BOARD_HEADERS}, "/api/write");
  await assert.rejects(
    BoardHttp.of().handleBoardRequest(farPut.ctx, routes, deps),
    (e) => e.code === "not_local",
    "远端 PUT 命中 localOnly write，回 403 而不是 405",
  );
});

test("第 5 步 路由匹配：精确命中，/api 未命中 404，其余交由静态资源处理", async () => {
  const calls = [];
  const routes = fixtureTable(calls);
  BoardAuth.of().configureBoardAuth(KEY, false);

  const unknownApi = ctxOf({headers: BOARD_HEADERS}, "/api/nope");
  await assert.rejects(
    BoardHttp.of().handleBoardRequest(unknownApi.ctx, routes, deps),
    (e) => e.code === "not_found_route" && e.message === "接口不存在",
  );

  const page = ctxOf({}, "/nope.js");
  assert.equal(await BoardHttp.of().handleBoardRequest(page.ctx, routes, deps), false);

  for (const url of ["/api/openfoo", "/api/open/1", "/api/open/"]) {
    const hit = ctxOf({headers: BOARD_HEADERS}, url);
    await assert.rejects(
      BoardHttp.of().handleBoardRequest(hit.ctx, routes, deps),
      (e) => e.code === "not_found_route",
      `${url} 不再被前缀吞并`,
    );
  }

  const query = ctxOf({headers: BOARD_HEADERS}, "/api/open?fresh=1");
  assert.equal(await BoardHttp.of().handleBoardRequest(query.ctx, routes, deps), true, "带查询串仍命中");
  assert.deepEqual(calls, ["open"]);
});

/* ---------- 端到端：统一信封与匹配兼容 ---------- */

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "capitalist-routes-"));
  for (const d of [
    "runtime",
    "ledger",
    "model",
    "board",
    "config",
    "meta",
    "workers",
    "sessions",
    "inbox",
    "mq",
    "guard",
    "brain",
    "reload",
    "locks",
    "archive",
    ".root",
  ]) {
    mkdirSync(join(root, ".capitalist", d), {recursive: true});
  }
  return root;
}

async function withBoard(fn) {
  const root = scratch();
  const served = await BoardServer.of().serveBoard({
    root, port: 0, out: () => {
    }
  });
  const base = new URL(`http://127.0.0.1:${served.server.address().port}`);
  const key = readFileSync(join(root, ".capitalist", "board", "key"), "utf8").trim();
  const headers = {
    cookie: `supervisor_board_key=${key}`,
    "x-capitalist-client": "board",
    origin: base.origin,
    "content-type": "application/json",
  };
  try {
    return await fn({base, headers, root});
  } finally {
    served.close();
    rmSync(root, {recursive: true, force: true});
  }
}

test("未知 /api 路径回 404 信封，不再是 HTML 200", async () => {
  await withBoard(async ({base, headers}) => {
    const res = await fetch(`${base.origin}/api/not-a-route`, {headers});
    assert.equal(res.status, 404);
    assert.match(String(res.headers.get("content-type")), /application\/json/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, "not_found_route");
    assert.equal(body.scope, "api");
    assert.equal(body.error, "接口不存在");
  });
});

test("方法不符回 405，带 allow 头与统一信封", async () => {
  await withBoard(async ({base, headers}) => {
    const res = await fetch(`${base.origin}/api/command`, {method: "GET", headers});
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
    const body = await res.json();
    assert.equal(body.code, "method_not_allowed");
    assert.equal(body.scope, "api");
    assert.equal(body.error, "只接受 POST");
  });
});

test("匹配兼容：前缀路径不再命中，查询串仍命中", async () => {
  await withBoard(async ({base, headers}) => {
    const ok = await fetch(`${base.origin}/api/skills?limit=1`, {headers});
    assert.equal(ok.status, 200);
    for (const path of ["/api/skillsfoo", "/api/skills/1"]) {
      const res = await fetch(`${base.origin}${path}`, {headers});
      assert.equal(res.status, 404, `${path} 精确匹配后不再命中`);
      assert.equal((await res.json()).code, "not_found_route");
    }
    const stream = await fetch(`${base.origin}/streamfoo`, {headers});
    assert.doesNotMatch(String(stream.headers.get("content-type")), /text\/event-stream/);
  });
});

test("业务拒绝经单一 catch 映射：不存在的派单是 target_missing / function", async () => {
  await withBoard(async ({base, headers}) => {
    const res = await fetch(`${base.origin}/api/confirm-dispatch`, {
      method: "POST",
      headers,
      body: JSON.stringify({id: "D-not-there"}),
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, "target_missing");
    assert.equal(body.scope, "function");
    assert.match(String(body.error), /任务不存在：D-not-there/);
  });
});

test("请求体不是合法 JSON 时回 bad_request，由入口统一读体", async () => {
  await withBoard(async ({base, headers}) => {
    const res = await fetch(`${base.origin}/api/confirm-dispatch`, {
      method: "POST",
      headers,
      body: "{不是 json",
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, "bad_request");
    assert.equal(body.scope, "api");
    assert.equal(body.error, "请求体不是合法 JSON");
  });
});

test("成功体保持原样，不套 { data } 也不带 code / scope", async () => {
  await withBoard(async ({base, headers}) => {
    const res = await fetch(`${base.origin}/api/skills`, {headers});
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.code, undefined);
    assert.equal(body.scope, undefined);
    assert.ok(Array.isArray(body.skills), "技能清单按业务对象原样返回");
  });
});

test("非回环来源拒绝：来源不匹配回 not_local（403）", async () => {
  await withBoard(async ({base, headers}) => {
    const res = await fetch(`${base.origin}/api/skills`, {
      headers: {...headers, origin: "http://evil.example"},
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.code, "not_local");
    assert.equal(body.scope, "api");
  });
});
