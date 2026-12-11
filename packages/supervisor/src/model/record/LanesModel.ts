/**
 * lane 注册表的读取：从 `sessions/`、`brain/` 与 `reload/session.json` 取代次与归属。
 *
 * 只读不写。折叠根据本模块的代次判断“哪些代还未折叠”，根据 `current` 判断某次会话属于哪条 lane。
 */

import {readdirSync, readFileSync} from "node:fs";
import {type FoldIndexRow, type FoldKind, type IndexState, FoldModel} from "./FoldModel";
import {LaneUtils} from "../../kernel/util/LaneUtils";
import {brain as brainLoc, reload as reloadLoc, sessions as sessionsLoc} from "./PathLayoutModel";

export interface PendingGen {
  lane: string;
  gen: number;
  kind: FoldKind;
  at: string;
}

interface CurrentLane {
  lane: string;
  gen: number;
  kind: FoldKind;
}

export class LanesModel {
  private static instance: LanesModel | null = null;

  static of(): LanesModel {
    return (LanesModel.instance ??= new LanesModel());
  }

  // 直接读取，绕过 `readJson` 的 300ms 缓存：折叠紧随换代，必须看到刚写入的代次。
  readJsonFresh<T>(file: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as T;
    } catch {
      return fallback;
    }
  }

  // 指定 lane 的当前代次；读不到返回 -1。
  currentGenOf(root: string, lane: string, kind: FoldKind): number {
    try {
      if (kind === "worker_lane") {
        const st = this.readJsonFresh<{ gen?: number } | null>(sessionsLoc.lane(root, lane), null);
        const gen = Number(st?.gen ?? -1);
        return Number.isFinite(gen) ? gen : -1;
      }
      if (kind === "supervisor_chat") {
        const st = this.readJsonFresh<{ gen?: number; workspace?: string } | null>(reloadLoc.session(root), null);
        const ws = String(st?.workspace ?? "");
        if (!ws || !lane.endsWith(`-w${ws}`)) return -1;
        const gen = Number(st?.gen ?? -1);
        return Number.isFinite(gen) ? gen : -1;
      }
      const st = this.readJsonFresh<{ gen?: number } | null>(brainLoc.lane(root, lane), null);
      const gen = Number(st?.gen ?? -1);
      return Number.isFinite(gen) ? gen : -1;
    } catch {
      return -1;
    }
  }

  nextGenFor(root: string, lane: string, gen: number, kind: FoldKind): number {
    const cur = this.currentGenOf(root, lane, kind);
    return cur > gen ? cur : -1;
  }

  pendingGens(root: string, state: IndexState): PendingGen[] {
    const out: PendingGen[] = [];
    const known = (lane: string, gen: number): boolean => {
      const row = state.latest.get(LaneUtils.foldIdOf(lane, gen));
      return Boolean(row) && (FoldModel.of().isTombstone(row as FoldIndexRow) || Number(row?.next_gen ?? -1) !== -1);
    };

    // 工作进程 lane：sessions/<base>.json 的 gen 大于已折叠代次。
    try {
      for (const name of readdirSync(sessionsLoc.dir(root))) {
        if (!name.endsWith(".json")) continue;
        const lane = name.slice(0, -".json".length);
        if (!LaneUtils.isHistoryLane(lane)) continue;
        const st = this.readJsonFresh<{ gen?: number; at?: string } | null>(sessionsLoc.lane(root, lane), null);
        const gen = Number(st?.gen ?? 0);
        if (!Number.isFinite(gen)) continue;
        for (let g = 0; g < gen; g += 1) {
          if (known(lane, g)) continue;
          out.push({lane, gen: g, kind: "worker_lane", at: String(st?.at ?? "")});
        }
      }
    } catch {
      // 无 sessions 目录：无工作进程 lane
    }

    // 判定脑 lane：brain/<base>.json。
    try {
      for (const name of readdirSync(brainLoc.dir(root))) {
        if (!name.endsWith(".json")) continue;
        const lane = name.slice(0, -".json".length);
        if (!LaneUtils.isHistoryLane(lane) || LaneUtils.foldKindOf(lane) !== "brain_lane") continue;
        const st = this.readJsonFresh<{ gen?: number; at?: string } | null>(brainLoc.lane(root, lane), null);
        const gen = Number(st?.gen ?? 0);
        if (!Number.isFinite(gen)) continue;
        for (let g = 0; g < gen; g += 1) {
          if (known(lane, g)) continue;
          out.push({lane, gen: g, kind: "brain_lane", at: String(st?.at ?? "")});
        }
      }
    } catch {
      // 无 brain 目录
    }

    // 监工 lane：reload/session.json 的 gen 与 workspace。
    try {
      const st = this.readJsonFresh<{
        gen?: number;
        workspace?: string;
        at?: string
      } | null>(reloadLoc.session(root), null);
      const ws = String(st?.workspace ?? "");
      const gen = Number(st?.gen ?? 0);
      if (ws && Number.isFinite(gen)) {
        const lane = `capitalist-chat-w${ws}`;
        for (let g = 0; g < gen; g += 1) {
          if (known(lane, g)) continue;
          out.push({lane, gen: g, kind: "supervisor_chat", at: String(st?.at ?? "")});
        }
      }
    } catch {
      // 无监工会话记录
    }

    return out.sort((a, b) => (a.at === b.at ? a.gen - b.gen : a.at < b.at ? -1 : 1));
  }

  // 全部已登记 lane 的当前代（不判断是否已折叠）。
  currentLanes(root: string): CurrentLane[] {
    const out: CurrentLane[] = [];
    try {
      for (const name of readdirSync(sessionsLoc.dir(root))) {
        if (!name.endsWith(".json")) continue;
        const lane = name.slice(0, -".json".length);
        if (!LaneUtils.isHistoryLane(lane)) continue;
        const st = this.readJsonFresh<{ gen?: number } | null>(sessionsLoc.lane(root, lane), null);
        const gen = Number(st?.gen ?? -1);
        if (Number.isInteger(gen) && gen >= 0) out.push({lane, gen, kind: "worker_lane"});
      }
    } catch {
      // 无 sessions 目录
    }
    try {
      for (const name of readdirSync(brainLoc.dir(root))) {
        if (!name.endsWith(".json")) continue;
        const lane = name.slice(0, -".json".length);
        if (!LaneUtils.isHistoryLane(lane)) continue;
        const st = this.readJsonFresh<{ gen?: number } | null>(brainLoc.lane(root, lane), null);
        const gen = Number(st?.gen ?? -1);
        if (Number.isInteger(gen) && gen >= 0) out.push({lane, gen, kind: "brain_lane"});
      }
    } catch {
      // 无 brain 目录
    }
    try {
      const st = this.readJsonFresh<{ gen?: number; workspace?: string } | null>(reloadLoc.session(root), null);
      const ws = String(st?.workspace ?? "");
      const gen = Number(st?.gen ?? -1);
      if (ws && Number.isInteger(gen) && gen >= 0) {
        out.push({lane: `capitalist-chat-w${ws}`, gen, kind: "supervisor_chat"});
      }
    } catch {
      // 无监工会话记录
    }
    return out;
  }

  /**
   * 会话 id 推断所属 lane，按三步固定顺序。
   *
   * 1. `sessions/<base>.json` 的 `current` 等于该 id（工作进程 lane）；
   * 2. `capitalist-chat-w<ws>-c|r<gen>` 前缀（监工对话）；
   * 3. `brain/<base>.json` 的 `current` 等于该 id（判定脑）。
   *
   * 三步均匹配不到时返回空串：调用方跳过折叠并记录事件，不猜测归属。
   */
  laneOfSessionId(root: string, sessionId: string): string {
    const id = String(sessionId ?? "").trim();
    if (!id) return "";
    try {
      for (const name of readdirSync(sessionsLoc.dir(root))) {
        if (!name.endsWith(".json")) continue;
        const lane = name.slice(0, -".json".length);
        if (!LaneUtils.isHistoryLane(lane)) continue;
        const st = this.readJsonFresh<{ current?: string } | null>(sessionsLoc.lane(root, lane), null);
        if (String(st?.current ?? "") === id) return lane;
      }
    } catch {
      // 无 sessions 目录
    }
    const chat = /^(capitalist-chat-w[a-z0-9]+)-[cr]\d+$/.exec(id);
    if (chat?.[1]) return chat[1];
    try {
      for (const name of readdirSync(brainLoc.dir(root))) {
        if (!name.endsWith(".json")) continue;
        const lane = name.slice(0, -".json".length);
        if (!LaneUtils.isHistoryLane(lane)) continue;
        const st = this.readJsonFresh<{ current?: string } | null>(brainLoc.lane(root, lane), null);
        if (String(st?.current ?? "") === id) return lane;
      }
    } catch {
      // 无 brain 目录
    }
    return "";
  }
}
