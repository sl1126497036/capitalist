/** 看板读缓存的统一失效入口。写动作完成后调用，保证下一次读取看到刚写入的状态。 */

import {ThreadPageService} from "./thread/ThreadPageService";
import {SourcesService} from "./message/SourcesService";
import {ThreadsService} from "./thread/ThreadsService";
import {MessageStreamService} from "./message/MessageStreamService";
import {SupervisorLogService} from "./message/SupervisorLogService";


// 视图缓存所需的最小接口：`BoardServer` 装配时注入，Service 不持有缓存实例。
interface ViewCacheLike {
  clear: () => void;
}

export class CacheService {
  private static instance: CacheService | null = null;

  static of(): CacheService {
    return (CacheService.instance ??= new CacheService());
  }

  /**
   * 清空看板全部读缓存。
   *
   * @param view 视图缓存（`/api/threads` 等按 TTL 缓存构建结果）。未传入时仅清除 Service 侧的读缓存，
   *   供不经过视图层的调用方使用。
   */
  invalidateBoardCaches(view?: ViewCacheLike): void {
    view?.clear();
    SourcesService.of().clearSourceCache();
    ThreadPageService.of().clearThreadsCaches();
    MessageStreamService.of().clearCache();
    SupervisorLogService.of().clearSupervisorLogCache();
  }
}
