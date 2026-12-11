/**
 * 前端投影模块加载器。
 *
 * `web/src/lib/*.js` 里有对服务端 `.ts` 的直接引用（`terms.ts`、`taskTitle.ts`），Node 直接
 * import 会以 `ERR_UNKNOWN_FILE_EXTENSION` 失败。测试使用 web 包自带的 vite 做一次 SSR 转译，
 * 取得的仍是同一份源码，不复制实现、不引入组件测试框架。
 */

const path = require("node:path");
const {createRequire} = require("node:module");

const WEB = path.resolve(__dirname, "..", "web");
const req = createRequire(path.join(WEB, "package.json"));

let server = null;

async function ensure() {
  if (server) return server;
  const {createServer} = req("vite");
  server = await createServer({
    root: WEB,
    /* 仅转译模块：不读取 vite.config.js、不扫描依赖，避免将 .html 入口当作依赖图。 */
    configFile: false,
    optimizeDeps: {noDiscovery: true},
    server: {middlewareMode: true},
    appType: "custom",
    logLevel: "error",
  });
  return server;
}

/** 按 web 根相对路径加载模块，如 `/src/lib/chatView.js`。 */
async function lib(rel) {
  const s = await ensure();
  return s.ssrLoadModule(rel);
}

async function close() {
  if (!server) return;
  await server.close();
  server = null;
}

module.exports = {lib, close};
