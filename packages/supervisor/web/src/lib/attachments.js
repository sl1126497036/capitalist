/**
 * 附件行的解析与投影：将正文里的 `[附件] 路径` / `[图1] 路径` 提取出来，按路径合成可渲染条目。
 *
 * 只接收数据并返回数据：不读 DOM、不写 `localStorage`、不发请求；图片地址由调用方提供的 `root`
 * 与 `origin` 拼装，缩略图与归属信息由调用方作为参数传入。
 */

const ATT_LINE = /^\s*\[(?:附件|图\s*\d*)\]\s*(.+)$/;
// 附件行可能出现在正文中间，不限于行首。
const ATT_INLINE = /\[(?:附件|图\s*\d*)\][\s\u3000]*([^\s<>"')]+\.(?:png|jpe?g|webp|gif))/gi;
const ATT_TAG = /\[(?:附件|图\s*\d*)\]/;

/**
 * 摘除附件行：整行是附件标记时归入 `files`，混在正文中的路径就地摘除并压缩多余空格。
 * @param {string} text
 * @returns {{text: string, files: string[]}}
 */
export function splitAtt(text) {
  const lines = String(text || "").split("\n");
  const kept = [];
  const files = [];
  for (const line of lines) {
    const m = ATT_LINE.exec(line);
    if (m) {
      files.push(m[1].trim());
      continue;
    }
    if (!ATT_TAG.test(line)) {
      kept.push(line);
      continue;
    }
    const rest = line
      .replace(ATT_INLINE, (_, f) => {
        files.push(String(f));
        return "";
      })
      .replace(/\s{2,}/g, " ")
      .trim();
    if (rest) kept.push(rest);
  }
  return {text: kept.join("\n").replace(/\n{3,}/g, "\n\n").trim(), files};
}

/**
 * 取图地址。`/api/attachment` 必须带 root：接口按服务启动时的任务根取文件，缺 root 时其他任务根的附件全部 404。
 * @param {string} path
 * @param {string} root
 * @param {string} [origin] 浏览器来源；测试里由调用方提供，默认取 `location.origin`
 */
export function attUrl(path, root, origin = globalThis.location?.origin || "") {
  const p = String(path || "").trim();
  if (!p) return "";
  const q = new URLSearchParams();
  q.set("path", p);
  if (root) q.set("root", String(root));
  return `${origin}/api/attachment?${q.toString()}`;
}

// 缩略图与放大预览共用取图地址：本地有图直接用，否则按路径走接口。
export function attSrc(path, local, root, origin) {
  const l = String(local || "").trim();
  if (l) return l;
  return attUrl(path, root, origin === undefined ? globalThis.location?.origin || "" : origin);
}

/**
 * 一条消息的附件投影。
 *
 * 归属以服务端写入的 `atts` 为准，正文里的路径行只在“本人的消息”里作为图片处理；
 * `attachments` 是本地回显，带 dataUrl 与缩略图。
 *
 * @param {object} m 消息
 * @param {boolean} allowText 是否将正文里的路径行作为图片处理（仅本人消息）
 * @param {{root?: string, thumbs?: object, meta?: object, origin?: string}} ctx
 * @returns {{text: string, list: Array<object>}}
 */
export function attOf(m, allowText = false, ctx = {}) {
  const own = Array.isArray(m?.attachments) ? m.attachments : [];
  const ownPaths = Array.isArray(m?.atts) ? m.atts.map((x) => String(x)) : [];
  const {text, files} = splitAtt(m?.text);
  const fromText = allowText ? files : [];
  const paths = [...ownPaths];
  for (const p of fromText) if (!paths.includes(p)) paths.push(p);
  for (const a of own) {
    const p = String(a.path || "");
    if (p && !paths.includes(p)) paths.push(p);
  }
  const meta = ctx.meta || {};
  const thumbs = ctx.thumbs || {};
  const list = paths.map((p) => {
    const hit = own.find((a) => String(a.path || "") === p);
    // 本地缓存缺失时向后端取文件；仅有路径行不算缩略图。
    const url = attSrc(p, hit?.thumb || hit?.url || thumbs[p], ctx.root, ctx.origin);
    const mm = meta[p] || {};
    return {
      path: p,
      name: String(hit?.name || mm.name || p.split(/[\\/]/).pop() || p),
      url,
      full: String(hit?.url || ""),
      thread: String(mm.thread || ""),
      tag: String(mm.tag || ""),
    };
  });
  return {text, list};
}
