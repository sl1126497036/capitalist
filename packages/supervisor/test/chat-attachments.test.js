/**
 * 附件投影 lib/attachments.js：附件行摘除、路径去重、取图地址与“只认本人消息”的判据。
 */

const test = require("node:test");
const assert = require("node:assert");

const {lib, close} = require("./web-lib.cjs");

let att;
test.before(async () => {
  att = await lib("/src/lib/attachments.js");
});
test.after(close);

test("① [附件] path 整行摘除并收进 files", () => {
  const r = att.splitAtt("看这张\n[附件] /tmp/a.png\n收工");
  assert.equal(r.text, "看这张\n收工");
  assert.deepEqual(r.files, ["/tmp/a.png"]);
});

test("② 正文中间的 [图1] xxx.png 被摘除且不留双空格", () => {
  const r = att.splitAtt("看图 [图1] /tmp/a.png 好看");
  assert.equal(r.text, "看图 好看");
  assert.deepEqual(r.files, ["/tmp/a.png"]);
});

test("③ atts 与 attachments 去重合并", () => {
  const r = att.attOf(
    {
      text: "",
      atts: ["/tmp/a.png"],
      attachments: [
        {path: "/tmp/a.png", url: "data:image/png;base64,AA"},
        {path: "/tmp/b.png", url: "data:image/png;base64,BB"},
      ],
    },
    false,
    {root: "/repo"},
  );
  assert.deepEqual(
    r.list.map((x) => x.path),
    ["/tmp/a.png", "/tmp/b.png"],
  );
  assert.deepEqual(
    r.list.map((x) => x.name),
    ["a.png", "b.png"],
  );
});

test("④ 只有路径行、没有本地图时不产缩略图，地址经接口返回", () => {
  const r = att.attOf({text: "[附件] /tmp/a.png", atts: ["/tmp/a.png"]}, true, {
    root: "/repo",
    origin: "https://board.local",
  });
  assert.equal(r.list.length, 1);
  assert.equal(r.list[0].url.startsWith("data:"), false);
  assert.equal(r.list[0].url, att.attUrl("/tmp/a.png", "/repo", "https://board.local"));
});

test("⑤ attUrl 带 root 参数", () => {
  const url = att.attUrl("/tmp/a b.png", "/repo", "https://board.local");
  assert.ok(url.startsWith("https://board.local/api/attachment?"));
  assert.ok(url.includes("root=%2Frepo"));
  assert.ok(url.includes("path=%2Ftmp%2Fa+b.png"));
  /* 缺 path 时不给地址。 */
  assert.equal(att.attUrl("", "/repo", "https://board.local"), "");
});

test("⑥ attOf(m, false) 不把监工消息里的 [附件] 行当图", () => {
  const m = {text: "回执如下\n[附件] /tmp/a.png", atts: []};
  assert.equal(att.attOf(m, false, {root: "/repo"}).list.length, 0);
  assert.equal(att.attOf(m, true, {root: "/repo"}).list.length, 1);
  /* 正文里的路径行无论是否算图，都要从正文移除。 */
  assert.equal(att.attOf(m, false, {}).text, "答复如下");
});
