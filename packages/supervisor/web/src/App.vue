<script setup>
/*
 * 页面装配：将 store 的分层连接到模板上。
 *
 * 模板仅读取 store 的值、仅调用 store 的方法；数据通道、时序、提示与异常处理均在
   * store/ 下按层实现（入口 store/index.js 有分层表）。出现新逻辑即说明层级放置有误。
 */
import {provide} from "vue";
import HeaderBar from "./components/header-bar";
import QueuePane from "./components/queue-pane";
import ChatPane from "./components/chat-pane";
import SupervisorStrip from "./components/supervisor-strip";
import ForestPane from "./components/forest-pane";
import HistoryPane from "./components/history-pane";
import {t} from "./lib/i18n.js";
import {HISTORY_PANE} from "./lib/features.js";
import {WIDTH_MAX, WIDTH_MIN} from "./composables/useQueueWidth.js";
import {useBoardStore} from "./store/index.js";

const store = useBoardStore();

// 页顶浮层的唯一出口：子组件 inject("notify") 报告操作结果与失败原因。
provide("notify", store.notify);

const {
  // 结构通道
  tasks,
  root,
  capitalist,
  capitalistLoaded,
  pausedView,
  boardHost,
  boardHostLabel,
  boardState,
  overview,
  threads,
  threadCounts,
  threadTotal,
  pauseSync,
  guardQueue,
  askQueue,
  sel,
  curThread,
  isSupervisor,
  alive,
  orderPanel,
  typing,
  readonly,
  runningCount,
  offlineKind,
  offlineView,
  applyPause,
  pickRoot,
  pickThread,
  pickSupervisor,
  load,
  onGuardDecided,
  onAskDecided,
  onAskDismissed,
  // 消息通道
  shownMessages,
  liveOut,
  tailMsg,
  msgTotal,
  msgTruncated,
  msgHasOlder,
  msgPending,
  supervisorOlderExpanded,
  supervisorUnread,
  loadOlder,
  collapseOlder,
  // 实时信号
  conn,
  fails,
  // 对话与动作
  talkBusy,
  sending,
  onSend,
  onHoldWorker,
  onHandback,
  cardBusy,
  onCloseTask,
  onDoneTask,
  onPromoteTask,
  onWakeTask,
  onClearThreads,
  onNewSession,
  onRevokeMsg,
  onClearCard,
  // 页面外壳
  notice,
  toast,
  err,
  errKind,
  loading,
  forestOpen,
  historyOpen,
  busyMask,
  cmdCopied,
  SUPERVISE_CMD,
  copySupervise,
  onLocateTask,
  // 左栏
  leftEl,
  queueWidth,
  queueCollapsed,
  dragging,
  resetWidth,
  onResizeStart,
  onResizeMove,
  onResizeEnd,
  onResizeCancel,
  onResizeKey,
  toggleQueue,
} = store;

// 左栏定位：编号到任务卡的匹配在 QueuePane 内完成；组件实例交由 store 转交事件。
const queuePane = store.queuePane;
// 首屏与切换任务根时由 store 调用；模板上的重试按钮沿用同一入口。
</script>

<template>
  <!-- 四层光晕须为 #app 的直接子元素（见 styles/app.css）。 -->
  <div class="glow-a" aria-hidden="true"/>
  <div class="glow-b" aria-hidden="true"/>

  <div class="page">
    <HeaderBar
      :online="Boolean(capitalist?.online)"
      :state="offlineKind"
      :detail="capitalist?.detail || ''"
      :running="Number(capitalist?.running || 0)"
      :root="root"
      :conn="conn"
      :fails="fails"
      :paused="pausedView"
      :overview="overview"
      :host="boardHost"
      :host-label="boardHostLabel"
      @history="historyOpen = true"
    />

    <div class="body">
      <!-- 未在线时渲染状态区；首帧未获取到 /api/supervisor 前按“连接中”处理；离线时不提供消息输入入口。 -->
      <template v-if="!capitalistLoaded || !capitalist?.online">
        <div v-if="!capitalistLoaded" class="boot-pane" role="status" aria-live="polite">
          <span class="boot-dots" aria-hidden="true"><i/><i/><i/></span>
          <span>{{ t("正在连接看板…") }}</span>
        </div>

        <div v-else class="off-pane">
          <div class="off-card" role="status">
            <div class="off-title">{{ offlineView.title }}</div>
            <p class="off-desc">{{ offlineView.desc }}</p>
            <div class="off-cmd">
              <code class="off-code">{{ SUPERVISE_CMD }}</code>
              <button type="button" class="off-copy" @click="copySupervise">
                {{ cmdCopied ? t("已复制") : t("复制命令") }}
              </button>
            </div>
            <p class="off-note">
              {{ t("该命令需在任务目录执行；监工启动后页面自动连接。") }}
            </p>
          </div>
        </div>
      </template>

      <template v-else>
        <!-- 收起时仅将外壳宽度过渡到 0，内部 QueuePane 固定 330 不重排；inert 保证收起后列表按钮不被 Tab 选中。 -->
        <div
          ref="leftEl"
          class="leftwrap"
          :class="{ collapsed: queueCollapsed, dragging }"
          :style="{ '--w-left': `${queueWidth}px` }"
          :inert="queueCollapsed"
          :aria-hidden="queueCollapsed ? 'true' : 'false'"
        >
          <!-- 监工 tab 与任务队列同属左栏，顶栏不渲染；数量多时整行横向滚动，不换行。
               只有一个监工时不渲染：行内名称与顶部重复。存在多个监工时才显示切换入口。 -->
          <SupervisorStrip
            v-if="tasks.length > 1"
            class="q-supervisor-strip"
            :tasks="tasks"
            :current="root"
            @pick="pickRoot"
          />

          <QueuePane
            ref="queuePane"
            :threads="threads"
            :dispatches="boardState?.dispatches || []"
            :current="sel"
            :total="threadTotal"
            :counts="threadCounts"
            :capitalist="capitalist || {}"
            :paused="pausedView"
            :pause-sync="pauseSync || ''"
            :root="root"
            :asks="askQueue"
            :guard-queue="guardQueue"
            :capitalist-unread="supervisorUnread"
            :collapsed="queueCollapsed"
            :busy-key="cardBusy"
            @pick="pickThread"
            @capitalist="pickSupervisor"
            @refresh="load"
            @close="onCloseTask"
            @promote="onPromoteTask"
            @wake="onWakeTask"
            @clear="onClearThreads"
            @clear-card="onClearCard"
            @forest="forestOpen = true"
          />
        </div>

        <!-- 左栏收起时分隔条一并移除（列宽已为 0，无可拖动的分界）。 -->
        <div
          v-if="!queueCollapsed"
          class="splitter"
          :class="{ dragging }"
          role="separator"
          tabindex="0"
          aria-orientation="vertical"
          :aria-label="t('任务队列宽度')"
          :aria-valuenow="queueWidth"
          :aria-valuemin="WIDTH_MIN"
          :aria-valuemax="WIDTH_MAX"
          @pointerdown="onResizeStart"
          @pointermove="onResizeMove"
          @pointerup="(e) => onResizeEnd(e, true)"
          @pointercancel="onResizeCancel"
          @lostpointercapture="onResizeCancel"
          @dblclick="resetWidth"
          @keydown="onResizeKey"
        />

        <ChatPane
          :sel="sel"
          :offline="capitalistLoaded && !capitalist?.online"
          :root="root"
          :messages="shownMessages"
          :live-out="liveOut"
          :tail-msg="tailMsg"
          :total="msgTotal"
          :truncated="msgTruncated"
          :can-load-older="isSupervisor && msgHasOlder"
          :older-expanded="isSupervisor && supervisorOlderExpanded"
          @load-older="loadOlder"
          @collapse-older="collapseOlder"
          :thread="curThread"
          :threads="threads"
          :dispatches="boardState?.dispatches || []"
          :capitalist="capitalist || {}"
          :paused="pausedView"
          :acceptance="orderPanel"
          :notice="notice"
          :sending="sending"
          :talk-busy="talkBusy"
          :readonly="readonly"
          :typing="typing"
          :loading="loading"
          :msg-pending="msgPending"
          :reload="capitalist?.reload || null"
          :can-interject="alive"
          :running="runningCount"
          :counts="threadCounts"
          :queue-collapsed="queueCollapsed"
          :guard-queue="guardQueue"
          :asks="askQueue"
          @guard-decided="onGuardDecided"
          @ask-decided="onAskDecided"
          @ask-dismissed="onAskDismissed"
          @toggle-queue="toggleQueue"
          @send="onSend"
          @hold="onHoldWorker"
          @wake="onWakeTask"
          @handback="onHandback"
          @pause="applyPause"
          @capitalist="pickSupervisor"
          @pick="pickThread"
          @locate="onLocateTask"
          @close="onCloseTask"
          @done="onDoneTask"
          @new-session="onNewSession"
          @revoke="onRevokeMsg"
          @refresh="load"
        />
      </template>

      <div v-if="err" class="errbar" :class="errKind" role="alert">{{ err }}</div>

      <!-- 阻塞蒙版：重载/重启与新建会话共用一层，文案由 store 的 busyMask 决定。
           捕获阶段拦截键盘，指针事件一律 prevent；对应状态结束后自动撤除。 -->
      <div
        v-if="busyMask"
        class="busy-mask"
        role="alertdialog"
        aria-modal="true"
        :aria-label="busyMask.title"
        @click.stop.prevent
        @pointerdown.stop.prevent
        @pointerup.stop.prevent
        @mousedown.stop.prevent
        @mouseup.stop.prevent
        @submit.stop.prevent
        @keydown.capture.stop.prevent
        @wheel.stop.prevent
      >
        <div class="busy-mask-box">
          <div class="busy-mask-title">
            <span class="busy-mask-spin" aria-hidden="true"></span>
            {{ busyMask.title }}
          </div>
          <div class="busy-mask-note">{{ busyMask.note }}</div>
        </div>
      </div>
    </div>
  </div>

  <Transition name="toastfade">
    <div v-if="toast" class="page-toast" :class="{ bad: toast.bad }" role="status">
      {{ toast.text }}
    </div>
  </Transition>

  <!-- 任务树看板 Teleport 到 body；关闭时不发送请求。 -->
  <ForestPane :root="root" :open="forestOpen" @close="forestOpen = false"/>
  <!-- 会话历史同样 Teleport；只读接口，打开时才获取。功能尚未完成，入口由 lib/features.js 关闭。 -->
  <HistoryPane v-if="HISTORY_PANE" :root="root" :open="historyOpen" @close="historyOpen = false"/>
</template>

<style scoped>
.page {
  position: relative;
  z-index: 1;
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: var(--s16) var(--s16) 0;
  background: var(--surface-2);
  /* 顶部两角贴窗口，不绘制圆角：左上角本就为 0，右上单独设 18px 会在深色底上留下缺口。 */
  border-radius: 0 0 16px 16px;
  overflow: hidden;
}

.body {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  /* 左右两栏各自是完整圆角卡片，卡片顶边即分隔线；不再绘制整行横线，
  否则会与两张卡片的边框形成两条平行线。底部留白使卡片下圆角不被窗口裁切。 */
  padding-bottom: var(--s10);
}

.leftwrap {
  flex: 0 0 auto;
  /* 只改变外壳宽度，内部 .queue 固定 330 不重排；右栏 flex:1 随之铺满。 */
  width: var(--w-left);
  /* 窗口窄于左栏宽度时左栏让出空间，分隔条跟随其右边界。 */
  max-width: 100%;
  /* 与右栏同为一套圆角卡片：任务队列不再是独立面板，监工 tab 条落在卡片内部。 */
  border: 1px solid var(--line);
  border-radius: var(--r-card);
  /* 左栏高度受 .body 约束，内部自行滚动，避免列高撑开整页。 */
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: width 240ms cubic-bezier(0.4, 0, 0.2, 1);
  will-change: width;
}

.leftwrap.collapsed {
  width: 0;
  /* 收起后只剩 2px 边框，会在左缘留下一条竖线；边框一并移除。 */
  border-width: 0;
}

.leftwrap.dragging {
  transition: none;
}

.q-supervisor-strip {
  flex: 0 0 auto;
  padding: 0 var(--s8);
  border-bottom: 1px solid var(--line-soft);
  overflow-x: auto;
  scrollbar-width: none;
}

.q-supervisor-strip::-webkit-scrollbar {
  display: none;
}

.q-supervisor-strip :deep(.strip) {
  padding: 0;
  gap: var(--s6);
  flex-wrap: nowrap;
  overflow-x: auto;
}

.q-supervisor-strip :deep(.tab) {
  height: 34px;
}

/* 中线为伪元素且 pointer-events: none，事件由外层 6px 宽的命中区域接收。 */
.splitter {
  position: relative;
  flex: 0 0 6px;
  width: 6px;
  margin-left: -3px;
  z-index: 2;
  cursor: col-resize;
  touch-action: none;
  outline: none;
}

/* 两栏各是带边框的圆角卡片，中间已由两条边框表达分界；
   中线默认透明，只在悬停与拖拽时出现，作为可拖动的提示。 */
.splitter::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 3px;
  width: 1px;
  background: transparent;
  pointer-events: none;
  transition: background 160ms ease;
}

.splitter:hover::before,
.splitter:focus-visible::before {
  background: var(--line-3);
}

.splitter.dragging::before {
  background: var(--info-line);
  width: 2px;
  left: 2px;
}

.leftwrap :deep(.queue) {
  /* 列方向以 flex-basis 覆盖组件自身的 330 宽度基准，高度按外壳撑满。 */
  flex: 1 1 auto;
  min-height: 0;
  transition: transform 240ms cubic-bezier(0.4, 0, 0.2, 1),
  opacity 240ms cubic-bezier(0.4, 0, 0.2, 1);
}

.leftwrap.collapsed :deep(.queue) {
  transform: translateX(-16px);
  opacity: 0.55;
}

/* 系统开启“减少动态效果”时直接切换宽度，不做过渡。 */
@media (prefers-reduced-motion: reduce) {
  .leftwrap,
  .leftwrap :deep(.queue) {
    transition: none;
  }
}

.errbar {
  position: absolute;
  left: var(--s16);
  right: var(--s16);
  bottom: var(--s8);
  padding: var(--s6) var(--s10);
  border-radius: var(--r-row);
  background: var(--bad-bg-2);
  border: 1px solid var(--bad-line);
  color: var(--t-row-bad-time);
  font-size: var(--f-tiny);
}

.errbar.promise {
  background: var(--note-bg);
  border-color: var(--note-line);
  color: var(--note-text);
}

.errbar.request {
  background: var(--info-bg);
  border-color: var(--info-line);
  color: var(--info-text);
}

/* 蒙版 fixed 覆盖视口，z-index 高于 app.css 的最高一层（9000）；光标保持普通箭头。 */
.busy-mask {
  position: fixed;
  inset: 0;
  z-index: 9500;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--veil);
  backdrop-filter: blur(3px);
  user-select: none;
}

.busy-mask-box {
  max-width: 420px;
  padding: var(--s16) var(--s16);
  border-radius: 14px;
  background: var(--surface-4);
  border: 1px solid var(--line-3);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.38);
  text-align: center;
}

.busy-mask-title {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--s6);
  font-size: var(--f-card);
  font-weight: 600;
  color: var(--t2);
}

.busy-mask-spin {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid var(--line-3);
  border-top-color: var(--info-line);
  animation: busy-mask-rotate 900ms linear infinite;
}

@keyframes busy-mask-rotate {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .busy-mask-spin {
    animation: none;
  }
}

.busy-mask-note {
  margin-top: var(--s6);
  font-size: var(--f-tiny);
  color: var(--t7);
  line-height: 1.7;
}

/* 浮层固定在页顶居中并自动消失；失败档（.bad）使用红色文字、停留更久。 */
.page-toast {
  position: fixed;
  top: 18px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 900;
  max-width: min(72vw, 640px);
  padding: 10px 18px;
  border-radius: 10px;
  /* 底色须不透明：--surface-3 在深色主题下为半透明，顶栏文字会透出；改用四套主题均不透明的 --raise。 */
  background: var(--raise, #101628);
  border: 1px solid var(--line-2);
  color: var(--t1, #f2f2f2);
  font-size: var(--f-tiny, 12px);
  line-height: 1.6;
  box-shadow: 0 10px 30px rgb(0 0 0 / 45%);
  pointer-events: none;
  /* 提示前的圆点按语义着色：成功使用 --ok、失败使用 --bad，与卡片状态点同一套。 */
  display: flex;
  align-items: center;
  gap: var(--s8, 8px);
}

.page-toast::before {
  content: "";
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ok, #4ec9a0);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok, #4ec9a0) 18%, transparent);
}

/*
 * 失败档取主题的 --bad：浮层底色跟 --raise 走，浅色主题下写死的浅红字压在近白底上读不出来。
 * 三套主题里 --bad 都是深红系（浅色 #bf3a2c / #d33a2b，深色 #f0563f），字色与底色始终分得开。
 */
.page-toast.bad {
  color: var(--bad, #bf3a2c);
}

.page-toast.bad::before {
  background: var(--bad, #ff6b6b);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--bad, #ff6b6b) 18%, transparent);
}

.toastfade-enter-active,
.toastfade-leave-active {
  transition: opacity 240ms ease, transform 240ms ease;
}

.toastfade-enter-from,
.toastfade-leave-to {
  opacity: 0;
  transform: translateX(-50%) translateY(-6px);
}

/* 首帧占位：仅在 /api/supervisor 首次返回前显示，与离线面板分属不同渲染层。 */
.boot-pane {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--s8);
  font-size: var(--f-body);
  color: var(--t5);
}

.boot-dots {
  display: inline-flex;
  gap: 3px;
}

.boot-dots i {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: currentColor;
  animation: bootpulse 1.1s ease-in-out infinite;
}

.boot-dots i:nth-child(2) {
  animation-delay: 0.15s;
}

.boot-dots i:nth-child(3) {
  animation-delay: 0.3s;
}

@keyframes bootpulse {
  0%, 80%, 100% {
    opacity: 0.25;
  }
  40% {
    opacity: 1;
  }
}

/* 离线主区：占满右栏，显示离线状态与启动方式，不渲染在线态控件。 */
/* 保持垂直居中，用下内边距上移内容，避免贴近顶部或落在视口偏下位置。 */
.off-pane {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  /* 空态贴近主区域上部：垂直居中会使矮窗口出现大面积空白，提示被状态条遮挡。 */
  align-items: flex-start;
  justify-content: center;
  padding: clamp(64px, 20vh, 220px) var(--s16) var(--s16);
}

.off-card {
  max-width: 460px;
  padding: 24px;
  border-radius: 14px;
  background: var(--surface-4);
  border: 1px solid var(--line-3);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.28);
  text-align: center;
}

.off-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--t1);
}

.off-desc {
  margin: 10px 0 0;
  font-size: var(--f-body);
  line-height: 1.7;
  color: var(--t4);
}

.off-cmd {
  display: flex;
  align-items: center;
  gap: var(--s8);
  margin-top: var(--s16);
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--search);
  border: 1px solid var(--line);
}

.off-code {
  flex: 1 1 auto;
  min-width: 0;
  overflow-x: auto;
  text-align: left;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--note-text);
  white-space: nowrap;
}

.off-copy {
  flex: 0 0 auto;
  padding: 4px 10px;
  border-radius: 7px;
  border: 1px solid var(--line-soft);
  background: var(--fill-weak);
  color: var(--t3);
  font-size: var(--f-tiny);
  cursor: pointer;
}

.off-copy:hover {
  color: var(--t1);
}

.off-note {
  margin: var(--s12) 0 0;
  font-size: var(--f-tiny);
  line-height: 1.7;
  color: var(--t6);
}
</style>
