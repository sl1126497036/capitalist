// HTTP 请求工具：发送请求并解析响应数据，异常时返回错误码而不抛出。

import {TextUtils} from "./TextUtils";

// 服务端信封的通用形状。不同服务的字段含义不同，此处只约定 code / msg / data。

// 本文件的阈值。调参只改这里。
const LIMITS = Object.freeze({

  httpTimeoutMs: 20_000,
});


export interface Envelope {
  code: number;
  msg?: string;
  data?: unknown;
}

export class HttpUtils {


  /**
   * 解析服务端信封。
   *
   * 只认“对象且 code 是数字”这一种形状。合法 JSON 但形状不符（裸字符串、数组、网关的 `null`）按协议错误处理，并带回原文前 200 字符；否则下游只会拿到 `code: undefined`，无法判断响应内容。
   *
   * @param fallbackCode 形状不符时使用的错误码。
   */
  private static parseEnvelope(text: string, fallbackCode: number): Envelope {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // 非 JSON 响应（网关错误页等）保留前 200 字符，便于定位
      return {code: fallbackCode, msg: text.slice(0, 200)};
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {code: fallbackCode, msg: `响应不是信封对象：${text.slice(0, 200)}`};
    }
    const env = parsed as Envelope;
    if (typeof env.code !== "number") {
      return {code: fallbackCode, msg: `信封缺少 code 字段：${text.slice(0, 200)}`};
    }
    return env;
  }

  /**
   * 发送 JSON POST 请求并解析服务端信封。
   *
   * @param url 目标地址。
   * @param headers 合并进默认请求头。
   * @param body 已序列化的请求体。
   * @returns 服务端信封。网络异常或超时时返回 `code: -1`，不抛出异常。
   */
  static async postJson(
    url: string,
    headers: Record<string, string> = {},
    body: string = "{}",
  ): Promise<Envelope> {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {Accept: "application/json", "Content-Type": "application/json", ...headers},
        body,
        signal: AbortSignal.timeout(LIMITS.httpTimeoutMs),
      });
      return HttpUtils.parseEnvelope(await res.text(), res.status);
    } catch (err) {
      return {code: -1, msg: TextUtils.errText(err)};
    }
  }

  /**
   * 发送 JSON GET 请求并解析服务端信封。
   *
   * @param url 目标地址。
   * @param headers 合并进默认请求头。
   * @returns 服务端信封。网络异常或超时时返回 `code: -1`，不抛出异常。
   */
  static async getJson(url: string, headers: Record<string, string> = {}): Promise<Envelope> {
    try {
      const res = await fetch(url, {
        headers: {Accept: "application/json", ...headers},
        signal: AbortSignal.timeout(LIMITS.httpTimeoutMs),
      });
      return HttpUtils.parseEnvelope(await res.text(), res.status);
    } catch (err) {
      return {code: -1, msg: TextUtils.errText(err)};
    }
  }
}
