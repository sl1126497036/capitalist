/**
 * 监工答复的显示规则：去掉复述性的派单动作行与指令结构行，实时推送与刷新重建共用同一份过滤。
 */

import {DirectiveLineRules} from "../../../domain/dispatch/DirectiveLineRules";


// 行内动作行须跟已知动作名，否则正文里普通的 `action:` 会被误截。
const INLINE_CONTROL_RE =
  /[ \t]*(?:DO|ACTION)\s*[:：]\s*(?:dispatch|amend|pause|resume|concurrency|retry|set-next|ask|instruct|intervene)\b[^\n]*/gi;


// 只复述派单动作的短句；“追加 / 改口”为 amend 的动作词。
const DISPATCH_ECHO_RE =
  /(调度指令|加入队列|已登记|登记为下一步|已执行|已派|已开|开一单|派发|发出|安排了|重派|已追加|追加到|追加给|改口|下一[轮次拍]生效|待执行|插队)/;


export interface SupervisorReplyFields {
  reply?: unknown;
  want?: unknown;
  applied?: unknown;
  acted?: unknown;
  // 落成的派单正文；旧事件不含正文字段。
  dispatch_text?: unknown;
  // 落成的指令 id；含指令 id 时消息流中存在对应的结构记录。
  directive?: unknown;
}

export class MsgViewService {
  private static instance: MsgViewService | null = null;

  static of(): MsgViewService {
    return (MsgViewService.instance ??= new MsgViewService());
  }

  // 归一化：去掉空白、标点与符号，只留文字与数字。
  private norm(text: string): string {
    return String(text || "")
      .replace(/[\s\p{P}\p{S}]+/gu, "")
      .toLowerCase();
  }

  private lcsLen(a: string, b: string): number {
    if (!a || !b) return 0;
    const n = a.length;
    const m = b.length;
    let prev = new Uint16Array(m + 1);
    let cur = new Uint16Array(m + 1);
    let best = 0;
    for (let i = 1; i <= n; i += 1) {
      const ca = a.charCodeAt(i - 1);
      for (let j = 1; j <= m; j += 1) {
        if (ca === b.charCodeAt(j - 1)) {
          const v = (prev[j - 1] ?? 0) + 1;
          cur[j] = v;
          if (v > best) best = v;
        } else {
          cur[j] = 0;
        }
      }
      const swap = prev;
      prev = cur;
      cur = swap;
      cur.fill(0);
    }
    return best;
  }

  private bigrams(text: string): Set<string> {
    const out = new Set<string>();
    for (let i = 0; i + 1 < text.length; i += 1) out.add(text.slice(i, i + 2));
    return out;
  }

  private overlapRatio(sentence: string, body: string): number {
    const s = MsgViewService.of().bigrams(sentence);
    if (s.size === 0) return 0;
    const b = MsgViewService.of().bigrams(body);
    let hit = 0;
    for (const g of s) if (b.has(g)) hit += 1;
    return hit / s.size;
  }

  // 短句仅按整句包含判定，不用公共子串与二元组比例，避免常用词重合误判。
  isDispatchRestatement(sentence: string, body: string): boolean {
    const ns = MsgViewService.of().norm(sentence);
    const nb = MsgViewService.of().norm(body);
    if (!ns || !nb) return false;
    if (ns.length >= 6 && nb.includes(ns)) return true;
    if (ns.length < 10) return false;
    const lcs = MsgViewService.of().lcsLen(ns, nb);
    if (lcs >= Math.max(10, Math.ceil(ns.length * 0.7))) return true;
    return MsgViewService.of().overlapRatio(ns, nb) >= 0.45;
  }

  /**
   * 一行的可见部分：整行是指令结构行时返回空串，否则去掉行内动作段。
   *
   * 整篇过滤与逐行流式推送共用同一判据，两条路径的正文才一致。
   */
  visibleLine(line: string): string {
    if (DirectiveLineRules.of().isStructuralLine(line)) return "";
    return line.replace(INLINE_CONTROL_RE, "").trimEnd();
  }

  /** 行首是否尚未定型：`D`、`DO` 与正文中的字符无法区分，推送后无法撤回，需等行首构成普通正文后再放行。 */
  controlHeadPending(line: string): boolean {
    const body = String(line || "").replace(/^\s+/, "");
    if (!body) return true;
    if (DirectiveLineRules.of().isStructuralLine(body)) return true;
    const up = body.toUpperCase();
    return DirectiveLineRules.of().heads.some(
      (h) => h.startsWith(up) || (up.startsWith(h) && /^\s*$/.test(up.slice(h.length))),
    );
  }

  stripControlLines(text: string): string {
    const kept: string[] = [];
    for (const raw of String(text || "").split(/\r?\n/)) {
      const line = MsgViewService.of().visibleLine(raw);
      if (line.trim()) kept.push(line);
    }
    return kept.join("\n").trim();
  }

  // `body` 为空时不做去重；返回空串表示整条均为复述，由调用方丢弃。
  stripDispatchEcho(reply: string, body: string): string {
    const text = MsgViewService.of().stripControlLines(reply);
    if (!text) return "";
    const nb = MsgViewService.of().norm(body);
    const parts = text.split(/(?<=[。！？!?；;\n])/).map((s) => s.trim()).filter(Boolean);
    const kept = parts.filter((s) => {
      const ns = MsgViewService.of().norm(s);
      if (!ns) return false;
      if (nb && MsgViewService.of().isDispatchRestatement(s, body)) return false;
      if (DISPATCH_ECHO_RE.test(s) && ns.length <= 30) return false;
      return true;
    });
    return kept.join("").trim();
  }

  // `acted` 为真表示动作已落成，此时叙述条不下发。
  supervisorReplyView(e: SupervisorReplyFields): string {
    if (e.acted === true) return "";
    const reply = MsgViewService.of().stripControlLines(String(e.reply ?? ""));
    // `applied` 中的 `但你没要求，已忽略` 为废弃文案，不显示。
    const raw = String(e.applied ?? "");
    const applied = /但你没要求，已忽略$/.test(raw) ? "" : raw;
    return `${reply}${applied ? `（${applied}）` : ""}`.trim();
  }
}
