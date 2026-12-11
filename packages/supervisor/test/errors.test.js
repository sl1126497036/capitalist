/**
 * 四类异常与 `code` 映射表（`core/errors.ts`）。
 *
 * 逐条核对 13 个 `code`：唯一 `scope`、流前/流内状态码、所属异常类。
 * 映射表少键或多键由类型层保证；这里核对取值，避免表写全但对错行列。
 */

const test = require("node:test");
const assert = require("node:assert");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {
  ApiError: API,
  DomainError: DOMAIN,
  ChannelError: CHANNEL,
  DialogError: DIALOG,
  ERROR_SPEC,
  AppError,
} = require("../dist/kernel/Errors.js");

/** 错误码映射表的 13 行，逐字抄成期望值：任何一行改动都必须同时改这里。 */
const TABLE = [
  ["bad_request", API, 400, 400, "api"],
  ["payload_too_large", API, 413, 413, "api"],
  ["not_local", API, 403, 403, "api"],
  ["method_not_allowed", API, 405, 405, "api"],
  ["not_found_route", API, 404, 404, "api"],
  ["internal", API, 500, 500, "api"],
  ["conflict", DOMAIN, 409, 409, "function"],
  ["target_missing", DOMAIN, 404, 404, "function"],
  ["rule_rejected", DOMAIN, 409, 409, "function"],
  ["quota_exhausted", CHANNEL, 503, 200, "channel"],
  ["auth_required", CHANNEL, 503, 200, "channel"],
  ["rate_limited", CHANNEL, 503, 200, "channel"],
  ["dialog_failed", DIALOG, 502, 200, "dialog"],
];

test("映射表：恰好 13 个 code，键名逐项对应", () => {
  assert.deepEqual(Object.keys(ERROR_SPEC).sort(), TABLE.map((r) => r[0]).sort());
  assert.equal(Object.keys(ERROR_SPEC).length, 13);
});

test("映射表：每个 code 的 scope 与流前/流内状态码逐条对齐", () => {
  for (const [code, , status, during, scope] of TABLE) {
    const spec = ERROR_SPEC[code];
    assert.ok(spec, `${code} 必须在映射表里`);
    assert.equal(spec.status, status, `${code} 流前状态码`);
    assert.equal(spec.during, during, `${code} 流内状态码`);
    assert.equal(spec.scope, scope, `${code} 的 scope`);
    assert.equal(new AppError(code, "样例").scope, scope, `${code} 构造出的 scope 与映射表一致`);
  }
});

test("映射表：同一 scope 只由固定几类 code 使用，不出现跨类复用", () => {
  const byScope = {};
  for (const [code, , , , scope] of TABLE) {
    byScope[scope] = [...(byScope[scope] ?? []), code];
  }
  assert.deepEqual(byScope.api, ["bad_request", "payload_too_large", "not_local", "method_not_allowed", "not_found_route", "internal"]);
  assert.deepEqual(byScope.function, ["conflict", "target_missing", "rule_rejected"]);
  assert.deepEqual(byScope.channel, ["quota_exhausted", "auth_required", "rate_limited"]);
  assert.deepEqual(byScope.dialog, ["dialog_failed"]);
});

test("四类异常：name 与 scope 由构造时查表得出，code 原样保留", () => {
  const cases = [
    [new API("bad_request", "接口错误"), "ApiError", "api", "bad_request"],
    [new DOMAIN("conflict", "已有结论"), "DomainError", "function", "conflict"],
    [new CHANNEL("rate_limited", "通道繁忙"), "ChannelError", "channel", "rate_limited"],
    [new DIALOG("对话中断"), "DialogError", "dialog", "dialog_failed"],
  ];
  for (const [err, name, scope, code] of cases) {
    assert.equal(err.name, name);
    assert.equal(err.scope, scope);
    assert.equal(err.code, code);
    assert.ok(err instanceof Error);
  }
});

test("四类异常：detail / extra / headers 默认为空，传入时原样保留", () => {
  const plain = new DOMAIN("target_missing", "没有这张单");
  assert.equal(plain.detail, "");
  assert.deepEqual(plain.extra, {});
  assert.deepEqual(plain.headers, {});

  const full = new CHANNEL("quota_exhausted", "额度已耗尽", {
    detail: "upstream 429",
    extra: {retry: 30},
    headers: {"retry-after": "30"},
  });
  assert.equal(full.detail, "upstream 429");
  assert.deepEqual(full.extra, {retry: 30});
  assert.deepEqual(full.headers, {"retry-after": "30"});
});
