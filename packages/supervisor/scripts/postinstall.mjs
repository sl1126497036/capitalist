#!/usr/bin/env node
/**
 * 安装后收尾入口。
 *
 * 从源码安装或在 CI 中执行 npm ci 时，dist 尚未生成，此时跳过收尾；
 * npm 发布包包含构建产物，会正常加载 PostinstallCommand。
 */
import {existsSync} from "node:fs";
import {fileURLToPath} from "node:url";

const entry = fileURLToPath(
  new URL("../dist/api/cli/PostinstallCommand.js", import.meta.url),
);

if (!existsSync(entry)) {
  process.exit(0);
}

try {
  await import(entry);
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `capitalist：安装收尾失败：${reason}；可执行 capitalist install 重试。\n`,
  );
}
