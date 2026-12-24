/**
 * 调度层实时进度：监工进程调用判定模型期间写入，独立启动的 `capitalist board` 进程据此显示
 * “仍在分析 / 正在执行某条核查命令”，而不是只看到静态的“待裁决”。
 *
 * 与 channel.json 同为 runtime 热状态：整份覆盖写、读时容错；判定正常结束即移除对应条目，
 * 进程被强杀留下的残条按更新时间过期，不依赖退出清理。
 */

import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {dirname} from "node:path";
import {runtime as runtimeLoc} from "../record/PathLayoutModel";

// 本文件阈值。调参只改此处。
const LIMITS = Object.freeze({
  // 超过该时长没有更新的条目视为僵死（监工被强杀、结束清理未执行），看板不再展示。
  staleMs: 5 * 60_000,
});

export type JudgePhase = "start" | "thinking" | "tool" | "text";

export interface JudgeProgressItem {
  // 本次判定调用的唯一键，结束时按该键移除。
  key: string;
  // 关联派单 id；全局判定（收尾复核、无归属提问）不带，只显示在监工状态行。
  dispatch?: string;
  // 判定会话基线名（capitalist-brain-triage 等），用于区分判定类型。
  lane: string;
  phase: JudgePhase;
  // 状态词（正在分析 / 正在执行命令 …），由活动服务按增量维护。
  label: string;
  // 单行细节（工具命令、文件路径或思考片段），可空。
  detail?: string;
  started_at: string;
  updated_at: string;
}

interface JudgeProgressFile {
  version: 1;
  items: JudgeProgressItem[];
}

export class JudgeProgressModel {
  private static instance: JudgeProgressModel | null = null;

  static of(): JudgeProgressModel {
    return (JudgeProgressModel.instance ??= new JudgeProgressModel());
  }

  file(root: string): string {
    return runtimeLoc.judgeProgress(root);
  }

  // 读取仍在有效期内的判定条目；文件缺失、损坏或字段异常时按“无进度”处理，绝不影响看板。
  read(root: string): JudgeProgressItem[] {
    const file = JudgeProgressModel.of().file(root);
    if (!existsSync(file)) return [];
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<JudgeProgressFile>;
      const now = Date.now();
      const items = Array.isArray(raw.items) ? raw.items : [];
      return items.filter((it): it is JudgeProgressItem => {
        if (!it || typeof it.key !== "string" || typeof it.label !== "string") return false;
        const ts = Date.parse(String(it.updated_at ?? ""));
        return Number.isFinite(ts) && now - ts <= LIMITS.staleMs;
      });
    } catch {
      return [];
    }
  }

  // 整份覆盖写入；调用方负责节流。写盘失败静默：进度只用于展示，不能影响判定主流程。
  write(root: string, items: JudgeProgressItem[]): void {
    try {
      const file = JudgeProgressModel.of().file(root);
      // runtime 目录通常由监工初始化创建；独立测试或异常缺失时这里兜底自建，recursive 对已存在目录为空操作。
      mkdirSync(dirname(file), {recursive: true});
      const payload: JudgeProgressFile = {version: 1, items};
      writeFileSync(file, `${JSON.stringify(payload, null, 1)}\n`, "utf8");
    } catch {
      // 同上：看板读不到进度时回落到静态状态词。
    }
  }
}
