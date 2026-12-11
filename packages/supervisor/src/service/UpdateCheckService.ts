/** npm 上的版本检查，只读：不发送安装命令、不修改本机配置；结果缓存 24 小时，`--version` 借助缓存补充一行提示，日常命令不联网。
 *  升级始终交由用户显式执行 `npm i -g capitalist`——CLI 运行时替换自身文件在 Windows 上会因占用失败，还可能残留不完整的包。 */

import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {dirname, join} from "node:path";
import {get} from "node:https";


// 本文件的阈值；调整参数仅在此处修改。
const LIMITS = Object.freeze({
  // 缓存有效期。一天一次足够，nvm 与环境迁移均不受影响。
  cacheTtlMs: 24 * 60 * 60 * 1000,
  // 单次请求的超时。离线环境按上限等待后放弃。
  defaultTimeoutMs: 3000,
});


// 包名与注册表地址。名字改动时两处一并修改。
const PACKAGE_NAME = "capitalist";

const REGISTRY_URL = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;


// 一次检查的结论。
export interface UpdateStatus {
  local: string;
  latest: string;
  outdated: boolean;
  // ISO 时间串，说明结论的取得时间
  checkedAt: string;
}


export type CheckOutcome =
  | { ok: true; status: UpdateStatus; cached: boolean }
  | { ok: false; message: string };

export class UpdateCheckService {
  private static instance: UpdateCheckService | null = null;

  static of(): UpdateCheckService {
    return (UpdateCheckService.instance ??= new UpdateCheckService());
  }

  // 缓存位置。`CAPITALIST_UPDATE_CACHE` 用于测试与多实例隔离，避免写入真实家目录。
  private cacheFile(): string {
    const env = process.env.CAPITALIST_UPDATE_CACHE;
    if (env) return env;
    return join(homedir(), ".capitalist", "update-check.json");
  }

  /**
   * 比较两个 `x.y.z` 版本号。
   *
   * 只处理数字段：本项目不使用预发布标签，遇到多余段按前列比较，避免在未发布过的
   * 形态上误判。
   *
   * @returns 负数表示 a 旧于 b，0 表示相同，正数表示 a 新于 b。
   */
  compareVersions(a: string, b: string): number {
    const pa = a.split(".").map((x) => Number.parseInt(x, 10));
    const pb = b.split(".").map((x) => Number.parseInt(x, 10));
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
      const x = pa[i] ?? 0;
      const y = pb[i] ?? 0;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }

  private readCache(local: string): UpdateStatus | null {
    try {
      const f = UpdateCheckService.of().cacheFile();
      if (!existsSync(f)) return null;
      const d = JSON.parse(readFileSync(f, "utf8")) as Partial<UpdateStatus>;
      if (typeof d.latest !== "string" || typeof d.checkedAt !== "string") return null;
      // 缓存里的判断只对同一下载版本有效：升级之后原有的“有新版本”可能不再成立。
      if (d.local !== local) return null;
      return {
        local,
        latest: d.latest,
        outdated: d.outdated === true,
        checkedAt: d.checkedAt,
      };
    } catch {
      return null;
    }
  }

  private writeCache(status: UpdateStatus): void {
    try {
      const f = UpdateCheckService.of().cacheFile();
      mkdirSync(dirname(f), {recursive: true});
      writeFileSync(f, JSON.stringify(status, null, 2), "utf8");
    } catch {
      // 写入失败只影响下次仍需联网，不影响本次结论。
    }
  }

  /**
   * 向注册表查询一次最新版本。
   *
   * @returns 版本号；包尚未发布（404）返回空串；网络或解析失败返回 `null`，由调用方
   *   区分“包不存在”与“查询失败”。
   */
  private fetchLatestVersion(timeoutMs: number): Promise<string | null> {
    return new Promise((resolve) => {
      const req = get(REGISTRY_URL, {timeout: timeoutMs}, (res) => {
        const code = res.statusCode ?? 0;
        if (code === 404) {
          res.resume();
          resolve("");
          return;
        }
        if (code !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          // 响应体只读取 version 字段；超过 64 KB 按异常响应处理。
          if (body.length < 64 * 1024) body += chunk;
        });
        res.on("end", () => {
          try {
            const v = (JSON.parse(body) as { version?: unknown }).version;
            resolve(typeof v === "string" ? v : null);
          } catch {
            resolve(null);
          }
        });
      });
      req.on("timeout", () => {
        req.destroy();
        resolve(null);
      });
      req.on("error", () => resolve(null));
    });
  }

  /**
   * 查一次是否有新版本。
   *
   * @param local 当前运行版本的版本号，由调用方提供，避免本模块依赖 CLI 层。
   * @param opts.force 忽略缓存，强制联网。
   */
  async checkUpdate(
    local: string,
    opts: { force?: boolean; timeoutMs?: number } = {},
  ): Promise<CheckOutcome> {
    if (!opts.force) {
      const cached = UpdateCheckService.of().readCache(local);
      if (cached) {
        const age = Date.now() - Date.parse(cached.checkedAt);
        if (Number.isFinite(age) && age >= 0 && age < LIMITS.cacheTtlMs) {
          return {ok: true, status: cached, cached: true};
        }
      }
    }

    const latest = await UpdateCheckService.of().fetchLatestVersion(opts.timeoutMs ?? LIMITS.defaultTimeoutMs);
    if (latest === null) {
      return {
        ok: false,
        message: `无法连接 npm 注册表（超时 ${opts.timeoutMs ?? LIMITS.defaultTimeoutMs} ms 或网络不可用），本次不判断版本`
      };
    }
    if (latest === "") {
      return {ok: false, message: `npm 上不存在 ${PACKAGE_NAME} 包，无法比较版本`};
    }

    const status: UpdateStatus = {
      local,
      latest,
      outdated: UpdateCheckService.of().compareVersions(local, latest) < 0,
      checkedAt: new Date().toISOString(),
    };
    UpdateCheckService.of().writeCache(status);
    return {ok: true, status, cached: false};
  }

  /**
   * 读缓存里的版本提示，供 `capitalist --version` 追加一行。
   *
   * 不联网：缓存过期或未缓存时返回 null，日常命令因此无额外等待。
   */
  cachedUpdateNotice(local: string): string | null {
    const cached = UpdateCheckService.of().readCache(local);
    if (!cached || !cached.outdated) return null;
    return `npm 上已有 ${cached.latest}，升级：npm i -g ${PACKAGE_NAME}`;
  }
}
