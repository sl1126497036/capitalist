/** 四类业务异常与 code 映射表。放在 kernel 区：Model 与 Service 均要抛，而 Model 不能反向依赖 API。
 *  每个 `code` 只对应一个 `scope` 与一组状态码，`Record<ErrorCode, ErrorSpec>` 约束下少键多键均编译失败。
 *  只依赖 `Error`，不引第三方包。 */

// 提示通道的唯一取值：决定前端走顶部弹窗还是消息气泡。
const ERROR_SCOPE = Object.freeze({
  api: "api",
  function: "function",
  channel: "channel",
  dialog: "dialog",
} as const);

export type ErrorScope = (typeof ERROR_SCOPE)[keyof typeof ERROR_SCOPE];

// 接口性失败：请求不成立，或服务端发生意外错误。
const API_CODE = Object.freeze({
  bad_request: "bad_request",
  payload_too_large: "payload_too_large",
  not_local: "not_local",
  method_not_allowed: "method_not_allowed",
  not_found_route: "not_found_route",
  internal: "internal",
} as const);

export type ApiCode = (typeof API_CODE)[keyof typeof API_CODE];

// 功能性失败：请求成立，但业务状态或规则拒绝。
const FUNCTION_CODE = Object.freeze({
  conflict: "conflict",
  target_missing: "target_missing",
  rule_rejected: "rule_rejected",
} as const);

export type FunctionCode = (typeof FUNCTION_CODE)[keyof typeof FUNCTION_CODE];

// 通道失败：上游模型通道不可用。
const CHANNEL_CODE = Object.freeze({
  quota_exhausted: "quota_exhausted",
  auth_required: "auth_required",
  rate_limited: "rate_limited",
} as const);

export type ChannelCode = (typeof CHANNEL_CODE)[keyof typeof CHANNEL_CODE];

// 对话失败：对话已开始后失败，只能落消息气泡。
const DIALOG_CODE = Object.freeze({
  dialog_failed: "dialog_failed",
} as const);

export type DialogCode = (typeof DIALOG_CODE)[keyof typeof DIALOG_CODE];

export type ErrorCode = ApiCode | FunctionCode | ChannelCode | DialogCode;

export interface ErrorOptions {
  // 面向开发者的补充，不直接进错误提示文案。
  detail?: string;
  // 405 的 allow 这类额外响应头，由入口在映射时并入。
  headers?: Record<string, string>;
  // 既有响应体字段，如 ctx-window 的 supported、413 的 limit。
  extra?: Record<string, unknown>;
  cause?: unknown;
}

export interface ErrorSpec {
  scope: ErrorScope;
  // 流未开始时使用。
  status: number;
  // 流已开始时使用；无流的类别与 status 相同。
  during: number;
}

/**
 * 13 个 code 的唯一映射表。
 *
 * `satisfies { [K in ErrorCode]: ErrorSpec }` 用映射类型精确校验：键集合必须与 `ErrorCode` 完全一致，
 * 多写一个键也会被拒绝（`Record` 允许额外键，映射类型不允许）。
 */
const ERROR_SPEC = {
  bad_request: {scope: ERROR_SCOPE.api, status: 400, during: 400},
  payload_too_large: {scope: ERROR_SCOPE.api, status: 413, during: 413},
  not_local: {scope: ERROR_SCOPE.api, status: 403, during: 403},
  method_not_allowed: {scope: ERROR_SCOPE.api, status: 405, during: 405},
  not_found_route: {scope: ERROR_SCOPE.api, status: 404, during: 404},
  internal: {scope: ERROR_SCOPE.api, status: 500, during: 500},
  conflict: {scope: ERROR_SCOPE.function, status: 409, during: 409},
  target_missing: {scope: ERROR_SCOPE.function, status: 404, during: 404},
  rule_rejected: {scope: ERROR_SCOPE.function, status: 409, during: 409},
  quota_exhausted: {scope: ERROR_SCOPE.channel, status: 503, during: 200},
  auth_required: {scope: ERROR_SCOPE.channel, status: 503, during: 200},
  rate_limited: {scope: ERROR_SCOPE.channel, status: 503, during: 200},
  dialog_failed: {scope: ERROR_SCOPE.dialog, status: 502, during: 200},
} as const satisfies { [K in ErrorCode]: ErrorSpec };

// 四类异常的公共基类：只承载 code / scope / detail / extra。
class AppError extends Error {
  // 同一 `code` 只有一个 `scope`，由此查表得出，不由调用方传。
  private static scopeOf(code: ErrorCode): ErrorScope {
    return ERROR_SPEC[code].scope;
  }

  readonly code: ErrorCode;
  readonly scope: ErrorScope;
  readonly detail: string;
  readonly headers: Record<string, string>;
  readonly extra: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, opts: ErrorOptions = {}) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.scope = AppError.scopeOf(code);
    this.detail = opts.detail ?? "";
    this.headers = opts.headers ?? {};
    this.extra = opts.extra ?? {};
    if (opts.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
  }
}

// 接口性异常：字段校验、协议拒绝、服务端意外错误。
class ApiError extends AppError {
  constructor(code: ApiCode, message: string, opts?: ErrorOptions) {
    super(code, message, opts);
    this.name = "ApiError";
  }
}

// 功能性异常：业务状态与规则拒绝。
class DomainError extends AppError {
  constructor(code: FunctionCode, message: string, opts?: ErrorOptions) {
    super(code, message, opts);
    this.name = "DomainError";
  }
}

// 通道异常：上游模型通道不可用。
class ChannelError extends AppError {
  constructor(code: ChannelCode, message: string, opts?: ErrorOptions) {
    super(code, message, opts);
    this.name = "ChannelError";
  }
}

// 对话异常：对话已开始后的失败。
class DialogError extends AppError {
  constructor(message: string, opts?: ErrorOptions) {
    super(DIALOG_CODE.dialog_failed, message, opts);
    this.name = "DialogError";
  }
}

export {
  API_CODE,
  ApiError,
  AppError,
  CHANNEL_CODE,
  ChannelError,
  DIALOG_CODE,
  DialogError,
  DomainError,
  ERROR_SCOPE,
  ERROR_SPEC,
  FUNCTION_CODE,
};
