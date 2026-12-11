/**
 * 实时通道：/stream 按会话推投影后的增量。
 *
 * 两帧各管一件事：`tail` 带末条消息本体，直接交给打字机，不取数；`change` 只说明列表结构变了
 * （新增一条、换了一条、正文回退），取一次增量补齐。连接按会话定位，切会话必须重建。
 *
 * 连续两次断开即降级为轮询，10 秒后重试；页面隐藏时停轮询并断开。
 */
import {ref} from "vue";

const STREAM_RETRY_MS = 10_000;
// 取数的合并窗口：多帧 change 与轮询叠加时只取一次。
const REFRESH_DEBOUNCE_MS = 400;
// 重连的合并窗口：连续切会话只建最后一条连接，避免连接风暴。
const RELINK_DEBOUNCE_MS = 200;

export function installStream(store) {
  store.conn = ref("connecting");
  store.fails = ref(0);
  store.pageHidden = false;

  let structTimer = 0;
  let msgTimer = 0;
  // 待裁决申请按结构轮询的节拍一起刷新：新申请转交用户后，弹窗要在下一轮轮询就出现。
  let guardTimer = 0;
  let askTimer = 0;
  let peekTimer = 0;
  let es = null;
  let linkKey = "";
  let linkTimer = 0;
  let streamFails = 0;
  let retryTimer = 0;
  let debounceTimer = 0;

  store.scheduleRefresh = () => {
    if (store.pageHidden) return;
    clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      store.loadMessages();
    }, REFRESH_DEBOUNCE_MS);
  };

  // 连接的目标：会话 id 与分片。监工面板没有会话，服务端改为盯事件文件。
  const linkOf = () => {
    if (!store.root.value) return "";
    const t = store.curThread.value;
    if (!t) return `${store.root.value}|`;
    return `${store.root.value}|${t.id}|${t.shard || ""}`;
  };

  const openStream = () => {
    clearTimeout(retryTimer);
    closeStream();
    // 没有任务根时无事可推：据实报“在线”，不报“已连接”。
    if (!store.root.value) {
      store.conn.value = "online";
      return;
    }
    // 监工面板不带会话：服务端按事件文件指纹报“有新事件”，正文仍由整窗合并给出。
    const t = store.curThread.value;
    try {
      es = new EventSource(`./stream?${store.q({thread: t?.id || "", shard: t?.shard || ""})}`);
    } catch {
      degrade();
      return;
    }
    es.addEventListener("open", () => {
      streamFails = 0;
      store.fails.value = 0;
      store.conn.value = "live";
    });
    es.addEventListener("tail", (evt) => {
      store.conn.value = "live";
      const d = parseFrame(evt);
      if (d?.message) store.tailMsg.value = {id: String(d.message.id ?? ""), message: d.message};
    });
    es.addEventListener("change", () => {
      store.conn.value = "live";
      // 末条换了，之前那帧不再是要打的目标；新内容由这一轮取数整条给出。
      store.tailMsg.value = null;
      store.scheduleRefresh();
    });
    es.addEventListener("error", () => {
      streamFails += 1;
      if (streamFails >= 2) degrade();
    });
  };
  store.openStream = openStream;

  // 连接目标变化才重建；同一目标上被反复调用直接返回，调用方可以每次取数都调。
  store.syncStream = () => {
    const key = linkOf();
    if (key === linkKey) return;
    linkKey = key;
    clearTimeout(linkTimer);
    linkTimer = window.setTimeout(() => {
      if (store.pageHidden) return;
      openStream();
    }, RELINK_DEBOUNCE_MS);
  };

  const closeStream = () => {
    if (!es) return;
    try {
      es.close();
    } catch {
      // 关闭失败不影响后续重连：引用置空即可。
    }
    es = null;
  };
  store.closeStream = closeStream;

  const degrade = () => {
    closeStream();
    if (store.conn.value !== "online") store.conn.value = "degraded";
    retryTimer = window.setTimeout(() => {
      if (!store.pageHidden) openStream();
    }, STREAM_RETRY_MS);
  };

  store.startTimers = () => {
    store.stopTimers();
    structTimer = window.setInterval(store.loadStructure, 5000);
    msgTimer = window.setInterval(store.loadMessages, 5000);
    guardTimer = window.setInterval(store.loadGuard, 5000);
    askTimer = window.setInterval(store.loadAsks, 5000);
    peekTimer = window.setInterval(store.peekSupervisorTotal, 10_000);
    store.peekSupervisorTotal();
  };
  store.stopTimers = () => {
    for (const id of [structTimer, msgTimer, guardTimer, askTimer, peekTimer]) clearInterval(id);
    structTimer = 0;
    msgTimer = 0;
    guardTimer = 0;
    askTimer = 0;
    peekTimer = 0;
  };

  // 页面隐藏时断开并停轮询，返回前台补取一次再继续。
  store.onVisibility = () => {
    store.pageHidden = document.hidden;
    if (store.pageHidden) {
      closeStream();
      store.stopTimers();
      return;
    }
    store.load();
    store.startTimers();
    linkKey = "";
    store.syncStream();
  };

  store.disposeStream = () => {
    store.stopTimers();
    closeStream();
    clearTimeout(retryTimer);
    clearTimeout(linkTimer);
    clearTimeout(debounceTimer);
  };
}

// 单帧解析失败按“没有这一帧”处理：正文的权威来源仍是取数。
function parseFrame(evt) {
  try {
    return JSON.parse(evt.data || "{}");
  } catch {
    return null;
  }
}
