/**
 * 宿主模型清单。多个面板会同时拉取，同一次会话内缓存并合并并发请求。
 * codebuddy 返回全量清单，claude 只返回示例别名并在 `reason` 给出说明。
 */

import {get as apiGet, post as apiPost} from "../api/client.js";
import {t} from "./i18n.js";

let cache = null;
let cacheAt = 0;
// 缓存存活时间：切换宿主后不沿用上一份清单，1 分钟后重新取数。
const TTL_MS = 60_000;
let inflight = null;

// 读清单；`force` 请求 `?fresh=1`，由后端重新解析宿主 CLI。
export async function loadModels(force = false) {
  if (!force && cache && Date.now() - cacheAt < TTL_MS) return cache;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      // 读失败要说明原因：不判 `r.ok` 时 500 会被视为“没有模型”。
      const d = await apiGet(`./api/models${force ? "?fresh=1" : ""}`, {quiet: false});
      cache = {
        models: Array.isArray(d.models) ? d.models.map(String) : [],
        host: String(d.host || ""),
        source: String(d.source || ""),
        // 宿主配置的默认模型，用于“宿主默认”一行。
        default_model: String(d.default_model || ""),
        reason: String(d.reason || ""),
      };
    } catch (e) {
      const reason = t("读模型清单失败：{e}", {e: e instanceof Error ? e.message : String(e)});
      // 已有清单时保留旧值，只补失败原因，不覆盖为空。
      cache = cache
        ? {...cache, reason}
        : {models: [], host: "", source: "", default_model: "", reason};
    } finally {
      inflight = null;
      cacheAt = Date.now();
    }
    return cache;
  })();
  return inflight;
}

// 发送指令；失败时抛出带可读原因的 Error。
async function postCommand(body, path = "./api/capitalist-command") {
  const d = await apiPost(path, body, {quiet: true});
  // 200 里的业务拒绝（`ok:false`）按失败处理；呈现交给调用方处理。
  if (d?.ok === false) throw new Error(d.error || d.reason || t("操作未生效"));
  return {ok: true, effective: String(d.effective || "")};
}

// 派单模型写入 `.capitalist/next_model.json` 后常驻生效，派单只读不消费；传空串清除设定。
export function setNextModel(root, model) {
  return postCommand({action: "next-model", arg: String(model || ""), ...(root ? {root} : {})});
}

/**
 * 自动补派模式写入 `.capitalist/config/auto-gap.json`，下次收尾复核读取后生效。
 * 模式：`off` 不补派、`limited` 按指定轮次补派、`unlimited` 无限制。
 */
export function setAutoGap(root, mode, rounds = 0) {
  let arg = "off";
  if (mode === "unlimited") arg = "unlimited";
  else if (mode === "limited") arg = String(Math.max(1, Math.trunc(rounds)));
  return postCommand({action: "auto-gap", arg, ...(root ? {root} : {})});
}

/**
 * 更换当前派单的对话模型：后端结束当前进程，监工重派时以 `--resume` 接回历史。
 * 传空串回到守卫或启动参数指定的模型。
 */
export function setWorkerModel(root, thread, model) {
  // /api/command 处理针对单个工作进程的动作；/api/capitalist-command 只处理监工级指令。
  return postCommand(
    {
      action: "worker-model",
      id: String(thread || ""),
      model: String(model || ""),
      ...(root ? {root} : {}),
    },
    "./api/command",
  );
}

// 监工对话层换模型：写 supervisor.json 的 supervisor_model，下一轮调用生效。
export function setSupervisorModel(root, model) {
  return postCommand({action: "capitalist-model", arg: String(model || ""), ...(root ? {root} : {})});
}

/**
 * 调整监工的并行度：复用 concurrency 指令通道（supervisor-direct 记录，由 loop 在下一轮执行）。
 * 参数合法性由 loop 校验，拒绝原因原样抛回。
 */
export function setConcurrency(root, n) {
  return postCommand({action: "concurrency", arg: String(n), ...(root ? {root} : {})});
}
