/**
 * 派单标题：派单在左栏、任务树与监工日志中的显示名称，统一在此定义一次。
 * 取值链固定为 声明标题 → 分片短名 → 验收判据首句 → 正文首段，纯文本变换，不读盘。
 * 前端构建直接编译本文件，不另存副本；创建派单、重派、看板、日志统一经 `titleOf` 取标题。
 */

import {TextUtils} from "../../kernel/util/TextUtils";

// 分片 id -> 中文短名；覆盖历史分片，用于旧记录没有 `title` 时回落补名。
export const SHARD_TITLES: Readonly<Record<string, string>> = Object.freeze({
  "api-latency": "首屏提速",
  "api-trim": "接口限长",
  "arch-split": "看板模块拆分",
  "audit-gate": "视觉验收门",
  "board-autostart": "看板自启",
  "chat-fix": "对话修复",
  "chat-stream": "消息流与输入区",
  "chat-wire": "对话区接线",
  "cleanup-artifacts": "产物清理",
  "cleanup-dead-config": "死配置清理",
  cli: "命令行整改",
  "collapse-ux": "折叠交互",
  "comments-core": "核心层注释",
  "comments-hostcli": "宿主层注释",
  community: "社区文件",
  "composer-resize": "输入区拖高",
  "controls-api": "指标与命令接口",
  "controls-engine": "暂停引擎",
  core: "核心层整改",
  "cost-data": "成本数据",
  "data-path-r2": "数据通路",
  "docs-dir": "文档与手册",
  "docs-root": "根文档",
  "drop-notify": "去掉通知铃",
  "engine-api": "会话消息接口",
  "engine-cli": "指令中断命令",
  "engine-core": "守卫热加载",
  "engine-guard": "进程回收",
  "engine-stream": "输出流式落盘",
  "final-cleanup": "兼容层清除",
  "fix-ask-scope": "提问按片停派",
  "fix-credential-visibility": "凭证可见",
  "fix-redispatch": "重派取守卫",
  "fix-task-title": "任务标题中文化",
  host: "宿主层整改",
  "icon-polish": "图标统一化",
  "image-preview": "图片预览",
  "incremental-poll-r3": "增量轮询",
  "independent-reviewer": "独立只读复查",
  "instance-paths": "实例路径隔离",
  "instance-switch": "实例切换",
  integrate: "脚本接线验收",
  main: "主流程",
  meta: "包元数据",
  "msg-attach-binding": "附件串消息",
  "msg-color-semantics": "消息配色分级",
  "msg-noise": "消息降噪",
  "orphan-fix": "孤儿进程回收",
  "parity-audit-b": "旧版功能对账",
  "pixel-restore": "像素级还原",
  "prompt-precision": "提示词精准",
  "queue-fix": "左栏补齐",
  "queue-list": "左栏队列",
  "queue-rework": "左栏筛选",
  "queue-shell": "左栏外壳",
  redesign: "布局与视觉",
  "refactor-log-pipeline": "日志管道合并",
  "release-notes": "变更日志",
  "render-fix": "进程列表修复",
  "revert-icon-overreach": "回退图标滥用",
  reviewer: "独立验收",
  scheduler: "调度健壮性",
  "scroll-base": "滚动条常驻",
  "scrollbar-fixed": "滚动条不抖",
  "shell-fix": "顶栏补齐",
  "shell-top": "顶栏与指标区",
  "stream-client": "前端推流",
  "stream-server": "服务端推流",
  "capitalist-reload": "监工上下文重载",
  "capitalist-task-list": "守卫整理",
  "capitalist-term-rename": "术语统一",
  "supervisor-entry": "监工条目",
  "tab-panel-layout": "选项卡联动",
  "theme-switch": "配色切换",
  themes: "主题配色",
  "titles-i18n": "标题与中英切换",
  "usage-source": "用量数据源补齐",
  "user-p0-fixes": "卡顿与遮挡",
  "ux-chat": "对话修复",
  "ux-chat-u2": "对话修复二轮",
  "ux-layout": "左栏布局",
  "ux-layout-u2": "左栏布局二轮",
  "ux-status": "状态显示",
  "ux-status-u2": "状态显示二轮",
  verify: "实测验收",
  "verify-precision": "验收门槛",
  visual: "视觉重做",
  "visual-chat": "右栏视觉",
  "visual-queue": "左栏视觉",
  "visual-shell": "顶栏视觉",
});

// 标题上限。调参只改这里。
export const LIMITS = Object.freeze({
  // 标题字符上限。
  titleMaxChars: 60,
});

const CJK = /[\u4e00-\u9fa5]/;

// 句读边界：句号、分号、问号、叹号、换行、逗号、冒号。顿号不在其中——顿号连接并列词
// （`test、scripts、.github`），若按顿号切分，标题会截在并列项之前，只剩开头动词。
const CLAUSE_BREAK = /[。；;！!？?\n，,：:]/;


export interface DispatchTitleInput {
  // 派单方在 `TITLE:` 行给出的标题，优先采用。
  title?: string | undefined;
  // 分片 id，用于查映射表。
  shard?: string | undefined;
  // 验收判据：说明做到什么才算完成，取其首句。
  acceptance?: string | undefined;
  // 派单正文，最后一级回落。
  action?: string | undefined;
}

export class DispatchTitleRules {
  private static instance: DispatchTitleRules | null = null;

  static of(): DispatchTitleRules {
    return (DispatchTitleRules.instance ??= new DispatchTitleRules());
  }

  // 统计汉字数，非汉字字符不计入。
  cjkCount(text: string): number {
    let n = 0;
    for (const ch of String(text ?? "")) if (CJK.test(ch)) n += 1;
    return n;
  }

  // 分片 id -> 中文短名；查不到时返回空串。
  shardTitle(shard: unknown): string {
    const id = String(shard ?? "").trim();
    if (!id) return "";
    return SHARD_TITLES[id] ?? SHARD_TITLES[id.toLowerCase()] ?? "";
  }

  /** 声明标题：折叠空白、须含汉字、超上限截断并留省略号；纯英文或纯符号按未声明处理，交由兜底。 */
  declaredTitle(raw: unknown): string {
    const t = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (!t || !CJK.test(t)) return "";
    return TextUtils.oneLine(t, LIMITS.titleMaxChars, {ellipsis: "free"});
  }

  // 标题兜底：正文中第一个含中文的句读段。两件事刻意不做：
  // 1. 不按字符白名单过滤：只保留汉字与数字会将 `加载 code-craft 技能` 截成 `加载技能`、删除路径，导致多张派单同名。
  // 2. 不判断哪一段是任务本体：`按…` 既可能是前提也可能是本体，误判的代价高于标题多带几个字。
  summarizeTitle(text: string): string {
    // 正文常以「任务对象：」开头，该短语是引导词而非标题；不剥离会使整批派单均命名为「任务对象」。
    const raw = TextUtils.stripListMark(String(text ?? "").trim())
      .replace(/^(任务对象|任务|对象|新任务)\s*[：:]\s*/, "");
    if (!raw) return "";
    const plain = raw
      .replace(/[（(][^）)]*[）)]/g, " ")
      .replace(/[`*|]/g, " ")
      .replace(/(^|\s)#{1,6}(?=\s)/g, " ");
    const clause = plain
      .split(CLAUSE_BREAK)
      .map((s) => s.replace(/\s+/g, " ").trim())
      .find((s) => DispatchTitleRules.of().cjkCount(s) >= 2);
    // 整段没有汉字时返回空串：英文正文的标题交由调用方的占位处理，不将英文作为标题。
    return clause ? TextUtils.oneLine(clause, LIMITS.titleMaxChars, {ellipsis: "free"}) : "";
  }

  // 唯一入口：声明标题 → 分片短名 → 验收判据首句 → 正文首段；四级均取不到时返回空串。
  // 创建派单、重派、看板、日志统一调用此入口；避免多处各写一套，导致同一派单在两个界面显示为两个标题。
  titleOf(input: DispatchTitleInput): string {
    const declared = DispatchTitleRules.of().declaredTitle(input.title);
    if (declared) return declared;
    const shard = DispatchTitleRules.of().shardTitle(input.shard);
    if (shard) return shard;
    const acceptance = DispatchTitleRules.of().summarizeTitle(String(input.acceptance ?? ""));
    if (acceptance) return acceptance;
    return DispatchTitleRules.of().summarizeTitle(String(input.action ?? ""));
  }
}
