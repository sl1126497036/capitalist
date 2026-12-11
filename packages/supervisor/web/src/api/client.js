/**
 * 看板前端的唯一请求入口。
 *
 * 三个函数 `get` / `post` / `stream` 覆盖全部接口；失败统一抛出 `ClientError`，
 * 并按服务端返回的 `scope` 选择提示通道：`api` / `function` 使用顶部弹窗，`channel` / `dialog` 使用消息气泡。
 * 调用方只决定是否静默（`quiet`），不再自行判断使用弹窗还是气泡。
 *
 * 仅使用浏览器内置的 `fetch` / `TextDecoder`，不引入第三方包。
 */

import {t} from "../lib/i18n.js";

// 两个提示出口，由 App.vue 在挂载时注入；未注入时回退为 console.error。
let outlets = {notify: null, bubble: null};

/**
 * 注入提示出口。幂等：重复调用只覆盖传入的出口。
 *
 * `notify(text)` 是顶部弹窗，`bubble(text)` 是消息气泡。
 */
export function configureClient({notify, bubble} = {}) {
  outlets = {
    ...outlets,
    ...(typeof notify === "function" ? {notify} : {}),
    ...(typeof bubble === "function" ? {bubble} : {}),
  };
}

/**
 * 请求失败。`code` / `scope` 取自服务端信封；服务端未提供这两个字段时按状态码回退处理。
 * `detail` 只供日志，不展示。
 */
export class ClientError extends Error {
  constructor({code, scope, status, message, detail} = {}) {
    super(message || t("请求失败 {m}", {m: status ?? 0}));
    this.name = "ClientError";
    this.code = code || "internal";
    this.scope = scope || "api";
    this.status = status ?? 0;
    this.detail = detail || "";
  }
}

/**
 * 无 `code` 的旧响应的回退处理：状态码 → [code, scope]。
 *
 * 只影响呈现，不修改服务端契约；服务端一旦提供 `code` / `scope`，以服务端为准。
 */
const STATUS_FALLBACK = {
  400: ["bad_request", "api"],
  401: ["not_local", "api"],
  403: ["not_local", "api"],
  404: ["not_found_route", "api"],
  405: ["method_not_allowed", "api"],
  409: ["conflict", "function"],
  413: ["payload_too_large", "api"],
  502: ["dialog_failed", "dialog"],
  503: ["rate_limited", "channel"],
  429: ["rate_limited", "channel"],
};

// 按 `scope` 选择出口；`bubble` 未注册时回退到 `notify`，两者均没有时仅记录日志。
function present(err) {
  const outlet =
    err.scope === "channel" || err.scope === "dialog"
      ? outlets.bubble || outlets.notify
      : outlets.notify || outlets.bubble;
  if (!outlet) {
    console.error(`[client] ${err.code} ${err.message}`);
    return;
  }
  try {
    outlet(err.message);
  } catch {
  }
}

// `quiet` 为真时仅抛出而不呈现；其余情况先呈现再抛出。
function raise(err, quiet) {
  if (!quiet) present(err);
  return err;
}

// 网络层失败（断网、进程已退出）不是服务端错误，统一按 `internal` 呈现；主动取消返回 null。
function networkError(err, signal) {
  // 主动取消原样抛出，调用方根据 `AbortError` 判断，而非显示为失败。
  if (signal?.aborted || err?.name === "AbortError") return null;
  return new ClientError({
    code: "internal",
    scope: "api",
    status: 0,
    message: t("网络连接失败，请确认看板进程仍在运行"),
    detail: String(err?.message || err || ""),
  });
}

// 从响应体解析信封；不是 JSON（HTML、空响应体）时按状态码回退处理，不将 HTML 放入提示。
async function errorOf(res) {
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const [fbCode, fbScope] = STATUS_FALLBACK[res.status] || ["internal", "api"];
  const code = typeof body?.code === "string" && body.code ? body.code : fbCode;
  const scope = typeof body?.scope === "string" && body.scope ? body.scope : fbScope;
  const message =
    typeof body?.error === "string" && body.error
      ? body.error
      : t("请求失败 {m}", {m: res.status});
  return new ClientError({
    code,
    scope,
    status: res.status,
    message,
    detail: typeof body?.detail === "string" ? body.detail : "",
  });
}

// 读取 JSON（或原始 Response）。默认 `quiet: true`：读接口多为轮询，失败由调用方在调用处显示。
export async function get(path, opts = {}) {
  const {quiet = true, signal, raw = false, headers} = opts;
  let res;
  try {
    res = await fetch(path, {
      headers: {accept: "application/json", ...(headers || {})},
      cache: "no-store",
      ...(signal ? {signal} : {}),
    });
  } catch (err) {
    const net = networkError(err, signal);
    if (!net) throw err;
    throw raise(net, quiet);
  }
  if (!res.ok) throw raise(await errorOf(res), quiet);
  if (raw) return res;
  return res.json();
}

// 写入 JSON。默认 `quiet: false`：写操作由用户主动触发，失败应立即可见。
export async function post(path, body, opts = {}) {
  const {quiet = false, signal, headers} = opts;
  let res;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: {"content-type": "application/json", ...(headers || {})},
      body: JSON.stringify(body ?? {}),
      ...(signal ? {signal} : {}),
    });
  } catch (err) {
    const net = networkError(err, signal);
    if (!net) throw err;
    throw raise(net, quiet);
  }
  if (!res.ok) throw raise(await errorOf(res), quiet);
  // 200 中的 `{ ok:false }` 是业务拒绝（如派单未被接受），交由调用方按返回值处理，不视为请求失败。
  return res.json().catch(() => ({}));
}

/**
 * SSE。成功返回收尾的 `done` 帧；流内错误帧转换为 `ClientError` 抛出，不再传递给 `onEvent`。
 *
 * 请求发出前失败使用普通 JSON 信封；头已发出后的失败只有流内 `kind:"error"` 帧可用，
 * 帧中携带 `code` / `scope`，据此选择通道。
 */
export async function stream(path, body, onEvent, opts = {}) {
  const {quiet = false, signal, headers} = opts;
  let res;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: {"content-type": "application/json", ...(headers || {})},
      body: JSON.stringify(body ?? {}),
      ...(signal ? {signal} : {}),
    });
  } catch (err) {
    const net = networkError(err, signal);
    if (!net) throw err;
    throw raise(net, quiet);
  }
  if (!res.ok || !res.body) throw raise(await errorOf(res), quiet);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let done = null;
  for (; ;) {
    const {done: ended, value} = await reader.read();
    if (ended) break;
    buf += dec.decode(value, {stream: true});
    let cut = buf.indexOf("\n\n");
    while (cut >= 0) {
      const chunk = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        let frame;
        try {
          frame = JSON.parse(line.slice(6));
        } catch {
          continue;
        }
        if (frame.kind === "error") {
          const err = new ClientError({
            code: frame.code,
            scope: frame.scope,
            status: res.status,
            message: String(frame.text || t("对话中断")),
          });
          throw raise(err, quiet);
        }
        if (frame.kind === "done") done = frame;
        else onEvent?.(frame);
      }
      cut = buf.indexOf("\n\n");
    }
  }
  return done;
}
