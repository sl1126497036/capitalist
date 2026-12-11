/*
 * 测试失败基线的解析与比对：将 TAP 里的失败行归到具体文件，再与已登记清单相减。
 *
 * 纯函数，不读文件、不打印：脚本负责 IO 与提示，本模块只输出结论，便于单独测试。
 */

import {relative} from "node:path";

/** 从 TAP 的失败行读取用例名，并在随后的 YAML 块里用 `location` 反查所属文件。 */
export function parseTapFailures(tap, pkgRoot) {
  const rows = [];
  let cur = null;
  for (const line of tap.split(/\r?\n/)) {
    const fail = /^\s*not ok\s+\d+\s+-\s+(.*)$/.exec(line);
    if (fail) {
      cur = {file: "", name: fail[1].trim()};
      rows.push(cur);
      continue;
    }
    if (/^\s*(?:ok|not ok)\s+\d+\s+-/.test(line)) {
      cur = null;
      continue;
    }
    if (!cur || cur.file) continue;
    const loc = /^\s*location:\s*'(.*)'\s*$/.exec(line);
    if (loc) cur.file = relative(pkgRoot, loc[1].replace(/:\d+:\d+$/, "")).split(/[\\/]/).join("/");
  }
  return rows
    .filter((r) => r.file)
    .map((r) => ({file: r.file, name: r.name, key: `${r.file}::${r.name}`}));
}

/** 基线清单的键集；同名用例换至其他文件仍计为另一项。 */
export function baselineKeys(baseline) {
  const out = new Set();
  for (const [file, names] of Object.entries(baseline?.files ?? {})) {
    for (const name of names) out.add(`${file}::${name}`);
  }
  return out;
}

/**
 * 与基线相减。
 *
 * - `fresh`：基线之外的新失败，必须判红。
 * - `fixed`：基线里登记、本次已通过的，可提示收紧。
 */
export function classifyFailures(failures, known) {
  const byKey = new Map();
  for (const f of failures) if (!known.has(f.key)) byKey.set(f.key, f);
  const failedKeys = new Set(failures.map((f) => f.key));
  const fixed = [...known].filter((k) => !failedKeys.has(k));
  return {fresh: [...byKey.values()], fixed, total: failures.length};
}
