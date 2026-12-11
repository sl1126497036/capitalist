/**
 * 删除 dist 中没有对应源文件的产物。
 *
 * tsc 只写不删除，两类残留会导致错误：
 *
 * 1. `x.ts` 拆分为 `x/index.ts` 后，`dist/x.js` 仍存在，`require("./x")` 会优先命中该文件；
 * 2. 源文件删除后，`dist/x.js` 仍存在，会被打包进发布包。
 *
 * 只比对源文件是否存在，不清空整个目录：`dist/board-web` 是 vite 产物，没有对应源文件。
 */
import {existsSync, readdirSync, rmdirSync, statSync, unlinkSync} from "node:fs";
import {join, relative} from "node:path";

const SRC = "src";
const DIST = "dist";
/** 非 tsc 产物，按目录整体跳过。 */
const SKIP_DIRS = new Set(["board-web"]);

/** 由深到浅列出空目录，先删除深层目录，父目录才可能随之变空。 */
function emptyDirs(dir, out = []) {
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(dir, name);
    if (SKIP_DIRS.has(name) || !statSync(full).isDirectory()) continue;
    emptyDirs(full, out);
    try {
      if (readdirSync(full).length === 0) out.push(full);
    } catch {
      /* 读不到则跳过 */
    }
  }
  return out;
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      walk(full, out);
    } else if (name.endsWith(".js") || name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

if (existsSync(DIST)) {
  const stale = [];
  for (const file of walk(DIST)) {
    const rel = relative(DIST, file);
    const source = join(SRC, rel.replace(/\.d\.ts$/, ".ts").replace(/\.js$/, ".ts"));
    if (!existsSync(source)) stale.push(file);
  }
  let removed = 0;
  let failed = 0;
  for (const file of stale) {
    try {
      unlinkSync(file);
      removed += 1;
    } catch {
      failed += 1;
    }
  }
  if (removed > 0) console.log(`[clean] 删除 ${removed} 个无对应源文件的产物`);
  if (failed > 0) {
    console.error(
      `[clean] ${failed} 个旧产物未删除，构建会加载旧模块。请解除文件占用后重新构建。`,
    );
    process.exit(1);
  }

  /*
   * 文件删除后遗留的空目录一并清理：模块目录改名后，空的旧目录会被误认为
   * 同名模块仍存在；`dist` 自身的空目录无关紧要，同样只删除空目录。
   */
  let dropped = 0;
  for (const dir of emptyDirs(DIST)) {
    try {
      rmdirSync(dir);
      dropped += 1;
    } catch {
      /* 非空或权限不足时保留，不影响构建 */
    }
  }
  if (dropped > 0) console.log(`[clean] 删除 ${dropped} 个空目录`);
}
