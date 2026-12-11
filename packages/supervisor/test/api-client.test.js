/**
 * 前端唯一请求入口（`web/src/api/client.js`）。
 *
 * 重点核对两件事：四类异常按 `scope` 分流到两个提示通道；`quiet` 不呈现但仍抛错。
 * 用替身 `fetch` 与 `Response` 驱动，不起真实端口；模块是 ESM，用动态 `import` 加载。
 */

const test = require("node:test");
const assert = require("node:assert");
const {join, resolve} = require("node:path");
const {pathToFileURL} = require("node:url");

const PKG = resolve(__dirname, "..");
const CLIENT_URL = pathToFileURL(join(PKG, "web/src/api/client.js")).href;

let mod = null;

async function client() {
  if (!mod) mod = await import(CLIENT_URL);
  return mod;
}

/** 用给定响应替换全局 `fetch`，调用结束后还原。 */
async function withFetch(impl, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

/** 一张 JSON 响应。 */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {"content-type": "application/json"},
  });
}

/** 记录两个出口收到的文案。 */
function outlets(c) {
  const seen = {notify: [], bubble: []};
  c.configureClient({
    notify: (text) => seen.notify.push(text),
    bubble: (text) => seen.bubble.push(text),
  });
  return seen;
}

test("四类异常按 scope 分流：api / function 显示顶部弹窗，channel / dialog 显示消息气泡", async () => {
  const c = await client();
  const cases = [
    ["api", "bad_request", 400],
    ["function", "conflict", 409],
    ["channel", "quota_exhausted", 503],
    ["dialog", "dialog_failed", 502],
  ];
  for (const [scope, code, status] of cases) {
    const seen = outlets(c);
    await withFetch(
      async () => jsonResponse({ok: false, error: `${code} 文案`, code, scope}, status),
      async () => {
        await assert.rejects(
          c.get("./api/x", {quiet: false}),
          (e) => e instanceof c.ClientError && e.code === code && e.scope === scope,
        );
      },
    );
    if (scope === "api" || scope === "function") {
      assert.deepEqual(seen.notify, [`${code} 文案`], `${scope} 应进顶部弹窗`);
      assert.deepEqual(seen.bubble, [], `${scope} 不应进气泡`);
    } else {
      assert.deepEqual(seen.bubble, [`${code} 文案`], `${scope} 应进消息气泡`);
      assert.deepEqual(seen.notify, [], `${scope} 不应进顶部弹窗`);
    }
  }
});

test("quiet：true 只抛错，不调用任何出口", async () => {
  const c = await client();
  const seen = outlets(c);
  await withFetch(
    async () => jsonResponse({ok: false, error: "读失败", code: "internal", scope: "api"}, 500),
    async () => {
      await assert.rejects(c.get("./api/x", {quiet: true}), c.ClientError);
    },
  );
  assert.deepEqual(seen.notify, []);
  assert.deepEqual(seen.bubble, []);
});

test("服务端未提供 code / scope 时按状态码回退：409→conflict/function，503→rate_limited/channel", async () => {
  const c = await client();
  const seen = outlets(c);
  await withFetch(async () => jsonResponse({error: "已有结论"}, 409), async () => {
    await assert.rejects(c.get("./api/x", {quiet: false}), (e) => e.code === "conflict" && e.scope === "function");
  });
  assert.deepEqual(seen.notify, ["已有结论"]);

  await withFetch(async () => jsonResponse({error: "通道繁忙"}, 503), async () => {
    await assert.rejects(c.get("./api/x", {quiet: false}), (e) => e.code === "rate_limited" && e.scope === "channel");
  });
  assert.deepEqual(seen.bubble, ["通道繁忙"]);
});

test("错误体非 JSON 时使用状态码回退文案，不将 HTML 写入提示", async () => {
  const c = await client();
  const seen = outlets(c);
  await withFetch(
    async () => new Response("<html>oops</html>", {status: 500, headers: {"content-type": "text/html"}}),
    async () => {
      await assert.rejects(
        c.get("./api/x", {quiet: false}),
        (e) => e.message === "请求失败 500" && e.code === "internal",
      );
    },
  );
  assert.deepEqual(seen.notify, ["请求失败 500"]);
});

test("post：200 里的 ok:false 是业务拒绝，照常返回体；4xx 才抛 ClientError", async () => {
  const c = await client();
  outlets(c);
  const rejected = await withFetch(
    async () => jsonResponse({ok: false, rejected: true, reason: "派单已结束"}, 200),
    async () => c.post("./api/capitalist-command", {action: "x"}),
  );
  assert.equal(rejected.rejected, true);
  assert.equal(rejected.reason, "派单已结束");

  await withFetch(async () => jsonResponse({
    ok: false,
    error: "缺少 id",
    code: "bad_request",
    scope: "api"
  }, 400), async () => {
    await assert.rejects(c.post("./api/command", {}), (e) => e.code === "bad_request" && e.status === 400);
  });
});

/** 把 SSE 文本包成一张流式响应。 */
function sseResponse(text, status = 200) {
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Response(body, {status, headers: {"content-type": "text/event-stream"}});
}

test("stream：done 帧作为返回值，正文帧交给 onEvent", async () => {
  const c = await client();
  outlets(c);
  const frames = [];
  const payload =
    'data: {"kind":"delta","text":"你"}\n\n' +
    'data: {"kind":"done","reply":"你好","display":"你好"}\n\n';
  const done = await withFetch(
    async () => sseResponse(payload),
    async () => c.stream("./api/capitalist-chat", {text: "hi"}, (f) => frames.push(f)),
  );
  assert.deepEqual(frames.map((f) => f.text), ["你"]);
  assert.equal(done.reply, "你好");
});

test("stream：流内错误帧转成 ClientError 并按 scope 显示气泡，onEvent 不再收到错误帧", async () => {
  const c = await client();
  const seen = outlets(c);
  const frames = [];
  const payload =
    'data: {"kind":"status","text":"正在思考"}\n\n' +
    'data: {"kind":"error","code":"auth_required","scope":"channel","text":"登录状态无效"}\n\n';
  await withFetch(async () => sseResponse(payload), async () => {
    await assert.rejects(
      c.stream("./api/capitalist-chat", {text: "hi"}, (f) => frames.push(f)),
      (e) => e instanceof c.ClientError && e.code === "auth_required" && e.scope === "channel",
    );
  });
  assert.deepEqual(frames.map((f) => f.kind), ["status"], "错误帧不进 onEvent");
  assert.deepEqual(seen.bubble, ["登录状态无效"]);
});

test("stream：请求发出前失败返回 JSON 信封，状态码与 code 来自服务端", async () => {
  const c = await client();
  const seen = outlets(c);
  await withFetch(
    async () => jsonResponse({ok: false, error: "没有内容", code: "bad_request", scope: "api"}, 400),
    async () => {
      await assert.rejects(
        c.stream("./api/capitalist-chat", {}, () => {
        }),
        (e) => e.code === "bad_request" && e.status === 400,
      );
    },
  );
  assert.deepEqual(seen.notify, ["没有内容"]);
});

test("取消请求原样抛出 AbortError，不当作服务端错误呈现", async () => {
  const c = await client();
  const seen = outlets(c);
  const abort = new Error("aborted");
  abort.name = "AbortError";
  const ac = new AbortController();
  ac.abort();
  await withFetch(
    async () => {
      throw abort;
    },
    async () => {
      await assert.rejects(c.get("./api/x", {quiet: false, signal: ac.signal}), (e) => e.name === "AbortError");
    },
  );
  assert.deepEqual(seen.notify, []);
  assert.deepEqual(seen.bubble, []);
});
