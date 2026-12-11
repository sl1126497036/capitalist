/**
 * 接口适配层：查询串拼装、读取失败回退、写接口返回结构、请求代次标记。
 *
 * 上层不关心 `fetch` 与 `ClientError` 的差别：读接口失败由调用方在调用处显示，
 * 写接口统一返回 `{ ok, data }`。代次标记让切换会话后延迟到达的响应直接作废。
 */
import {get as apiGet, post as apiPost} from "../api/client.js";

export function installApi(store) {
  // 切换任务根或会话时更新请求代次，过期响应的结果直接忽略，避免覆盖新数据。
  let epoch = 0;

  // 查询串：跳过空值，保留 0 与 false。
  store.q = (params) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.set(k, String(v));
    return u.toString();
  };

  // 读接口失败由调用方在调用处显示（errbar / 默认值），故默认静默。
  store.getJson = (url) => apiGet(url);

  // 单个接口失败只影响该块，返回默认值而不抛出。
  store.safe = async (url, fallback) => {
    try {
      return await apiGet(url);
    } catch {
      return fallback;
    }
  };

  // 消息获取区分失败与零条；失败不转为默认值。
  store.tryJson = async (url) => {
    try {
      return {ok: true, data: await apiGet(url)};
    } catch (e) {
      return {ok: false, error: e instanceof Error ? e.message : String(e)};
    }
  };

  /**
   * 写接口：保留 `{ ok, data }` 结构供现有调用点读取返回值。
   * 只调用 `post`，不另行实现请求；失败时将 `ClientError` 转换为 `{ ok:false, data:{ error } }`。
   */
  store.postJson = async (url, body) => {
    try {
      const data = await apiPost(url, body, {quiet: true});
      return {ok: data?.ok !== false, data};
    } catch (e) {
      return {ok: false, data: {error: e instanceof Error ? e.message : String(e)}};
    }
  };

  store.nextEpoch = () => {
    epoch += 1;
    return epoch;
  };
  store.epoch = () => epoch;
}
