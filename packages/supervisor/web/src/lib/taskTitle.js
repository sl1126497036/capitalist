/**
 * 任务标题取值：接口 `title` -> 分片映射 -> 验收判据首句 -> 正文摘要，不回落到分片 id。
 *
 * 取值顺序、分片映射与摘要算法全部取服务端 `src/domain/dispatch/DispatchTitleRules.ts` 的那一份：
 * 前端构建会将该 `.ts` 一并编译（`lib/fmt.js` 引用 `context/TermsService.ts` 正是经由这条路径）。
 * 本文件只保留 `taskTitle` 这一层“按 thread 对象取值”的包装，不再自带兜底顺序与字数上限。
 *
 * 标题规则只此一份，不要在前端复写：若另存 `summarizeTitle`，服务端修正后副本不会同步，
 * 同一个任务会在左栏与看板显示成两个标题。
 *
 * 也不再按字数截断：服务端保存的标题由派单方给出，长度已在写入时定过；前端再次截断，
 * 会将“校验 cli 文案”切成“校验 cli 文”，同一批派单又出现同名。显示宽度交给 CSS 省略。
 */

import {DispatchTitleRules} from "../../../src/domain/dispatch/DispatchTitleRules.ts";

// `fallback` 仅在无标题来源时由调用方给定；取不到标题时留空，不使用占位文案。
export function taskTitle(t, fallback = "") {
  const title = DispatchTitleRules.of().titleOf({
    title: String(t?.title || ""),
    shard: t?.shard,
    acceptance: t?.acceptance,
    action: t?.action,
  });
  return title || fallback;
}
