/**
 * 收尾补派的状态：`.capitalist/runtime/wrapup.json` 的唯一读写入口。
 * 记录两项状态：已自动补派的批次与轮次；待用户确认的一轮补派。
 * 这两项不能记在派单上：`note` 会被裁决结论覆盖。
 */

import {JsonFileUtils} from "../../kernel/util/JsonFileUtils";
import {runtime} from "./PathLayoutModel";


// 拟补派的派单：派单正文与交给界面的标题。
export interface WrapUpPendingItem {
  action: string;
  title: string;
}

// 正在等用户确认的一轮补派。
export interface WrapUpPending {
  // 对应的问题编号。
  ask: string;
  at: string;
  // 复核给出的缺口理由，确认时原样展示。
  why: string;
  items: WrapUpPendingItem[];
}

// 文件内容。
export interface WrapUpState {
  // 已自动补派的批次键；与当前批次相同时才计入轮次。
  filled_batch?: string;
  // 该批次已自动补派的轮次；旧版文件只记批次标记，读入时按 1 轮换算。
  filled_rounds?: number;
  pending?: WrapUpPending;
}

export class WrapUpStateModel {
  private static instance: WrapUpStateModel | null = null;

  static of(): WrapUpStateModel {
    return (WrapUpStateModel.instance ??= new WrapUpStateModel());
  }

  // 状态文件的绝对路径：`<root>/.capitalist/runtime/wrapup.json`。
  wrapUpPath(root: string): string {
    return runtime.wrapup(root);
  }

  // 读状态。字段不全的待确认轮次直接丢弃，宁可重新复核一次，也不按不完整内容建立派单。
  read(root: string): WrapUpState {
    const raw = JsonFileUtils.of().readJson<Record<string, unknown> | null>(WrapUpStateModel.of().wrapUpPath(root), null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const pending = WrapUpStateModel.of().pendingOf(raw.pending);
    const batch = String(raw.filled_batch ?? "").trim();
    const filled = Math.trunc(Number(raw.filled_rounds));
    const rounds = Number.isSafeInteger(filled) && filled >= 1 ? filled : 1;
    return {
      ...(batch ? {filled_batch: batch, filled_rounds: rounds} : {}),
      ...(pending ? {pending} : {}),
    };
  }

  // 写状态。待确认为空时不保留字段；轮次只在有批次标记时一并写入。
  save(root: string, state: WrapUpState): void {
    const pending = state.pending;
    const batch = String(state.filled_batch ?? "").trim();
    const rounds = Math.max(1, Math.trunc(Number(state.filled_rounds ?? 0)));
    JsonFileUtils.of().writeJson(WrapUpStateModel.of().wrapUpPath(root), {
      ...(batch ? {filled_batch: batch, filled_rounds: rounds} : {}),
      ...(pending ? {pending} : {}),
      at: new Date().toISOString(),
    });
  }

  private pendingOf(raw: unknown): WrapUpPending | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    const ask = String(r.ask ?? "").trim();
    if (!ask || !Array.isArray(r.items)) return null;
    const items: WrapUpPendingItem[] = [];
    for (const it of r.items) {
      if (!it || typeof it !== "object" || Array.isArray(it)) continue;
      const row = it as Record<string, unknown>;
      const action = String(row.action ?? "").trim();
      const title = String(row.title ?? "").trim();
      if (action && title) items.push({action, title});
    }
    if (items.length === 0) return null;
    return {ask, at: String(r.at ?? ""), why: String(r.why ?? ""), items};
  }
}
