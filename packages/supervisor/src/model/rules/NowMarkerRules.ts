/** 立即执行标记 `--now` 的解析：只认指令开头（`dispatch --now [分类] …`）或紧跟分类标签之后（`dispatch [分类] --now …`），
 *  中间有无空格均视为有效——模型两种写法均会出现，只识别一种会将标记留在正文里：既不生效，又成为任务内容，还不会在答复中说明。
 *  其余位置原样保留并置 `stray`，由调用方在答复里说明未生效。 */

export interface NowMarker {
  // 去掉已识别标记后的指令文本。
  text: string;
  // 指令是否带立即执行标记。
  now: boolean;
  // 去掉已识别标记后，正文里是否还残留 `--now`（未识别，按正文保留）。
  stray: boolean;
}

export class NowMarkerRules {
  private static instance: NowMarkerRules | null = null;

  static of(): NowMarkerRules {
    return (NowMarkerRules.instance ??= new NowMarkerRules());
  }

  // 取出立即执行标记；位置不合法时不改动正文，只置 `stray` 供答复说明。
  takeNowMarker(text: string): NowMarker {
    const src = String(text ?? "");
    const lead = /^\s*--now(?=\s|$|\[)/i.exec(src);
    if (lead) {
      const rest = src.slice(lead[0].length).trim();
      return {text: rest, now: true, stray: /--now/i.test(rest)};
    }
    const tagged = /^(\s*\[[^\]\n]*\])\s*--now(?=\s|$)/i.exec(src);
    if (tagged) {
      const rest = `${tagged[1]}${src.slice(tagged[0].length)}`.trim();
      return {text: rest, now: true, stray: /--now/i.test(rest)};
    }
    return {text: src, now: false, stray: /--now/i.test(src)};
  }
}
