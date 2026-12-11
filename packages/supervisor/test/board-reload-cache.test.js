/** 内部结构测试：绑定 dist 内部模块路径，随结构重构同步调整，不视为对外行为契约。 */

/**
 * 看板热重载的缓存清理。
 *
 * 该路径的失效方式较为隐蔽：入口解析失败时 `walk` 遍历空集合，函数正常返回且日志无异常，
 * 但看板始终使用启动时加载的代码版本。因此这里断言“清理后两个目录为空，其他目录仍存在”。
 */

const test = require("node:test");
const assert = require("node:assert");
const {join, resolve} = require("node:path");

const PKG = resolve(__dirname, "..");
const DIST = join(PKG, "dist");

const {BoardModuleReloadService} = require("../dist/service/BoardModuleReloadService.js");

const cachedUnder = (dir) => Object.keys(require.cache).filter((id) => id.startsWith(dir + "/"));

test("清缓存只动看板两个目录", () => {
  // 先让看板模块进入缓存：入口会带进 api/board 与 service/board 两棵子树。
  const before = require("../dist/api/board/BoardServer.js").BoardServer.of();
  const apiDir = join(DIST, "api", "board");
  const serviceDir = join(DIST, "service", "board");
  assert.ok(cachedUnder(apiDir).length > 0, "前置条件：看板入口已进入缓存");
  assert.ok(cachedUnder(serviceDir).length > 0, "前置条件：看板实现已进入缓存");
  const modelBefore = cachedUnder(join(DIST, "model")).length;
  const loopBefore = cachedUnder(join(DIST, "service", "loop")).length;

  const cleared = BoardModuleReloadService.of().clearBoardModuleCache();

  assert.ok(cleared > 0, "应当清理模块，而不是空转");
  assert.deepEqual(cachedUnder(apiDir), [], "api/board 应清空");
  assert.deepEqual(cachedUnder(serviceDir), [], "service/board 应清空");
  assert.equal(cachedUnder(join(DIST, "model")).length, modelBefore, "model 不动：共享状态不能分裂");
  assert.equal(cachedUnder(join(DIST, "service", "loop")).length, loopBefore, "循环侧模块不动");

  // 清完之后重新 require 取到的是新模块：单例会换成新的实例。
  const after = require("../dist/api/board/BoardServer.js").BoardServer.of();
  assert.notEqual(after, before, "重新加载应得到新的看板实例");
});

test("重复清理是幂等的", () => {
  require("../dist/api/board/BoardServer.js");
  const first = BoardModuleReloadService.of().clearBoardModuleCache();
  const second = BoardModuleReloadService.of().clearBoardModuleCache();
  assert.ok(first > 0);
  assert.equal(second, 0, "已清空的缓存再次清理不应清到任何模块");
});
