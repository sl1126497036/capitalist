/**
 * localStorage 适配：读取失败或不可写（隐私模式、配额已满）时一律按「没有值」处理，不抛出异常。
   * 只在本模块访问存储；lib/ 下的模块只接收入参与返回值。
 */

export function readStored(key) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? "" : String(v);
  } catch {
    return "";
  }
}

export function writeStored(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // 写入失败只影响下次进入时的默认值，当前会话仍生效。
  }
}

export function removeStored(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // 删除失败意味着仍有旧值，下次进入时按旧值处理。
  }
}

// 存储 JSON：读取失败（缺失、被截断、类型不符）时返回 fallback。
export function readJson(key, fallback) {
  const raw = readStored(key);
  if (!raw) return fallback;
  try {
    const v = JSON.parse(raw);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

export function writeJson(key, value) {
  let text = "";
  try {
    text = JSON.stringify(value);
  } catch {
    return;
  }
  writeStored(key, text);
}
