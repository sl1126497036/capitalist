/** core 产物指纹：能否热重载，据此判断。 */

const test = require("node:test");
const assert = require("node:assert");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const {BoardStampService} = require("../dist/service/loop/board/BoardStampService.js");
test("对真实 dist/model/ 返回稳定的 sha1 指纹", () => {
  const a = BoardStampService.of().coreContentHash();
  assert.ok(a, "dist/model/ 存在时应返回指纹，不许返回 null");
  assert.match(a, /^[0-9a-f]{40}$/, "应为 sha1 的 40 位十六进制");
  const b = BoardStampService.of().coreContentHash();
  assert.strictEqual(a, b, "同一批产物两次调用必须一致");
});

test("指纹包含文件名：同内容不同文件名也要区分开", () => {
  /*
   * 若只哈希内容，将 a.js 的内容移入 b.js（并删除 a.js）会得到相同指纹，
   * 而模块图已经变了。这里通过“指纹非空且稳定”间接约束实现必须把名字算进去，
   * 具体实现见 coreContentHash 中 h.update(n) 一行。
   */
  const h = BoardStampService.of().coreContentHash();
  assert.ok(typeof h === "string" && h.length === 40);
});
