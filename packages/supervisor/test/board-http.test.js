/**
 * 看板请求响应统一入口（`board/http.ts`）：响应写入、唯一失败映射与请求体读取。
 *
 * 四个函数只依赖 `BoardCtx` 的 `req` / `res` / `url`，用事件源替身即可覆盖
 * 空体、超限、非法 JSON、带查询串与无查询串几类取值，不必起真实端口。
 */

const test = require("node:test");
const assert = require("node:assert");
const {EventEmitter} = require("node:events");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {BoardHttp} = require(join(PKG, "dist/api/board/BoardHttp.js"));
const {BODY_LIMIT} = require(join(PKG, "dist/api/board/routeDef.js"));
const {ApiError, DomainError, ChannelError, DialogError} = require("../dist/kernel/Errors.js");

/**
 * 一次请求的替身：`req` 只发 `data` / `end`，`res` 记录状态码、响应头与响应体。
 *
 * `end()` 之后补发 `finish`，让“先回响应、finish 后断连接”的路径能被观察到。
 */
function fakeCtx({url = "/", headers = {}, method = "POST", sent = false, type = ""} = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  req.method = method;
  req.url = url;
  req.resumeCount = 0;
  req.destroyed = false;
  req.resume = () => {
    req.resumeCount += 1;
  };
  req.destroy = () => {
    req.destroyed = true;
  };
  const res = new EventEmitter();
  res.status = 0;
  res.headers = {};
  res.body = "";
  res.chunks = [];
  res.ended = false;
  res.headersSent = sent;
  res.writeHead = (code, headers_) => {
    res.status = code;
    res.headers = headers_ ?? {};
    res.headersSent = true;
  };
  res.getHeader = (name) => (name === "content-type" ? type : undefined);
  res.write = (chunk) => {
    res.chunks.push(chunk);
  };
  res.end = (body) => {
    if (body !== undefined) res.body = body;
    res.ended = true;
    /* 真实响应里 finish 在 end 之后异步到达，替身遵循该时序。 */
    process.nextTick(() => res.emit("finish"));
  };
  return {
    ctx: {
      req, res, url, opts: {root: PKG}, cachedView: () => {
      }
    }, req, res
  };
}

/** 按 `data` + `end` 的顺序喂完请求体。 */
function feed(req, text) {
  if (text !== "") req.emit("data", Buffer.from(text, "utf8"));
  req.emit("end");
}

test("sendJson：默认 200，固定带 content-type 与 no-store", () => {
  const {ctx, res} = fakeCtx();
  BoardHttp.of().sendJson(ctx, {ok: true});
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(res.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(res.body), {ok: true});
  assert.equal(res.ended, true);
});

test("sendJson：另给状态码与额外头，extra 不进响应体", () => {
  const {ctx, res} = fakeCtx();
  BoardHttp.of().sendJson(ctx, {ok: false}, 405, {headers: {allow: "POST"}, extra: {ok: false}});
  assert.equal(res.status, 405);
  assert.equal(res.headers.allow, "POST");
  assert.equal(res.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(res.body), {ok: false}, "extra 只给 fail 用，sendJson 不并入");
});

test("appErrorOf：四类异常原样保留，未知异常归一为 internal 且原始消息进 detail", () => {
  const known = new DomainError("conflict", "已有结论");
  assert.equal(BoardHttp.of().appErrorOf(known), known);

  const unknown = BoardHttp.of().appErrorOf(new Error("ENOENT /home/x"));
  assert.equal(unknown.name, "ApiError");
  assert.equal(unknown.code, "internal");
  assert.equal(unknown.message, "服务内部错误");
  assert.equal(unknown.detail, "ENOENT /home/x", "内部路径只进 detail，不进 error");
});

test("fail：错误体固定五段，状态码与 scope 取自映射表", () => {
  const api = fakeCtx();
  BoardHttp.of().fail(api.ctx, new ApiError("bad_request", "缺少 id"));
  assert.equal(api.res.status, 400);
  assert.equal(api.res.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(api.res.body), {
    ok: false,
    error: "缺少 id",
    code: "bad_request",
    scope: "api",
  });

  const fn = fakeCtx();
  BoardHttp.of().fail(fn.ctx, new DomainError("rule_rejected", "当前状态不允许"));
  assert.equal(fn.res.status, 409);
  assert.equal(JSON.parse(fn.res.body).scope, "function");

  const ch = fakeCtx();
  BoardHttp.of().fail(ch.ctx, new ChannelError("quota_exhausted", "额度已耗尽"));
  assert.equal(ch.res.status, 503);
  assert.equal(JSON.parse(ch.res.body).scope, "channel");

  const dlg = fakeCtx();
  BoardHttp.of().fail(dlg.ctx, new DialogError("对话中断"));
  assert.equal(dlg.res.status, 502);
  assert.equal(JSON.parse(dlg.res.body).scope, "dialog");
});

test("fail：extra 并入响应体，headers 并入响应头，detail 只在存在时出现", () => {
  const {ctx, res} = fakeCtx();
  BoardHttp.of().fail(
    ctx,
    new ApiError("payload_too_large", "请求体过大", {extra: {limit: 10}, detail: "declared 11"}),
  );
  assert.equal(res.status, 413);
  assert.deepEqual(JSON.parse(res.body), {
    ok: false,
    error: "请求体过大",
    code: "payload_too_large",
    scope: "api",
    detail: "declared 11",
    limit: 10,
  });

  const m = fakeCtx();
  BoardHttp.of().fail(m.ctx, new ApiError("method_not_allowed", "只接受 POST", {headers: {allow: "POST"}}));
  assert.equal(m.res.status, 405);
  assert.equal(m.res.headers.allow, "POST");
  assert.equal(JSON.parse(m.res.body).detail, undefined, "未返回 detail 时不显示 detail 字段");
});

test("fail：头已发出且是 SSE，只补一帧错误事件后结束，不再写 JSON", () => {
  const {ctx, res} = fakeCtx({sent: true, type: "text/event-stream; charset=utf-8"});
  BoardHttp.of().fail(ctx, new DialogError("上游连接已关闭"));
  assert.equal(res.status, 0, "不二次写头");
  assert.equal(res.body, "", "不写 JSON 体");
  assert.equal(res.ended, true);
  const frame = JSON.parse(String(res.chunks.join("")).replace(/^data: /, "").trim());
  assert.deepEqual(frame, {kind: "error", code: "dialog_failed", scope: "dialog", text: "上游连接已关闭"});
});

test("fail：头已发出但不是 SSE，只结束连接，不写事件帧", () => {
  const {ctx, res} = fakeCtx({sent: true, type: "application/octet-stream"});
  BoardHttp.of().fail(ctx, new ApiError("internal", "服务内部错误"));
  assert.equal(res.status, 0);
  assert.equal(res.chunks.length, 0);
  assert.equal(res.ended, true);
});

test("readJsonBody：合法 JSON 返回对象", async () => {
  const {ctx, req} = fakeCtx();
  const p = BoardHttp.of().readJsonBody(ctx, "control");
  feed(req, '{"id":"6-1"}');
  assert.deepEqual(await p, {id: "6-1"});
});

test("readJsonBody：空体默认返回 {}", async () => {
  const {ctx, req} = fakeCtx();
  const p = BoardHttp.of().readJsonBody(ctx, "control");
  feed(req, "");
  assert.deepEqual(await p, {});
});

test("readJsonBody：空体 reject 抛 bad_request 请求体为空", async () => {
  const {ctx, req} = fakeCtx();
  const p = BoardHttp.of().readJsonBody(ctx, "prose", {empty: "reject"});
  feed(req, "   ");
  await assert.rejects(p, (e) => e.code === "bad_request" && e.scope === "api" && e.message === "请求体为空");
});

test("readJsonBody：非法 JSON 抛 bad_request 请求体不是合法 JSON", async () => {
  const {ctx, req} = fakeCtx();
  const p = BoardHttp.of().readJsonBody(ctx, "control");
  feed(req, "{不是 json");
  await assert.rejects(p, (e) => e.code === "bad_request" && e.message === "请求体不是合法 JSON");
});

test("readJsonBody：content-length 已超限，立即抛 413 并带上限，finish 后断开连接", async () => {
  const {ctx, req, res} = fakeCtx({headers: {"content-length": String(BODY_LIMIT.control + 1)}});
  await assert.rejects(
    BoardHttp.of().readJsonBody(ctx, "control"),
    (e) => e.code === "payload_too_large" && e.extra.limit === BODY_LIMIT.control,
  );
  assert.equal(req.destroyed, false, "尚未返回响应，暂不中断连接");
  /* 调用方把异常交给 fail 之后，finish 到了才断。 */
  BoardHttp.of().fail(ctx, new ApiError("payload_too_large", "请求体过大", {extra: {limit: BODY_LIMIT.control}}));
  assert.equal(res.status, 413);
  await new Promise((r) => setImmediate(r));
  assert.equal(req.destroyed, true, "响应 finish 后断开，不再收体");
});

test("readJsonBody：分块累计超限，丢弃已缓存分块，end 时抛 413", async () => {
  const {ctx, req} = fakeCtx();
  const p = BoardHttp.of().readJsonBody(ctx, "control");
  req.emit("data", Buffer.alloc(BODY_LIMIT.control, 0x20));
  req.emit("data", Buffer.alloc(1, 0x20));
  assert.equal(req.resumeCount, 1, "超限后 resume 丢弃剩余");
  req.emit("data", Buffer.alloc(64, 0x20));
  req.emit("end");
  await assert.rejects(p, (e) => e.code === "payload_too_large" && e.extra.limit === BODY_LIMIT.control);
});

test("readJsonBody：上限按字节算，4000 个汉字已超过 control 的 10000 字节", async () => {
  const payload = JSON.stringify({t: "中".repeat(4000)});
  assert.ok(payload.length < BODY_LIMIT.control, "字符数在上限内");
  assert.ok(Buffer.byteLength(payload, "utf8") > BODY_LIMIT.control, "字节数超上限");
  const {ctx, req} = fakeCtx();
  const p = BoardHttp.of().readJsonBody(ctx, "control");
  feed(req, payload);
  await assert.rejects(p, (e) => e.code === "payload_too_large");
});

test("parseQuery：带查询串取值，无查询串返回空表", () => {
  assert.equal(BoardHttp.of().parseQuery(fakeCtx({url: "/api/alerts?level=P0&limit=5"}).ctx).get("level"), "P0");
  assert.equal(BoardHttp.of().parseQuery(fakeCtx({url: "/api/alerts?level=P0&limit=5"}).ctx).get("limit"), "5");
  assert.equal(BoardHttp.of().parseQuery(fakeCtx({url: "/api/tasks"}).ctx).get("limit"), null);
  assert.equal(BoardHttp.of().parseQuery(fakeCtx({url: "/api/tasks"}).ctx).has("fresh"), false);
  assert.equal(BoardHttp.of().parseQuery(fakeCtx({url: "/api/tasks?"}).ctx).toString(), "");
  assert.equal(BoardHttp.of().parseQuery(fakeCtx({url: "/api/models?fresh=1"}).ctx).get("fresh"), "1");
  /* 编码与重复键使用 URLSearchParams 的既有语义。 */
  assert.equal(BoardHttp.of().parseQuery(fakeCtx({url: "/api/alerts?since=2026-11-26T00%3A00%3A00Z"}).ctx).get("since"), "2026-11-26T00:00:00Z");
});
