/**
 * 输入行下方的功能提示：常量数组定时轮换。
 *
 * `pointer-events: none` 且绝对定位在输入行水平中线，不遮挡输入；只做展示，
 * 不参与提交判定。
 */
import {computed, onMounted, onUnmounted, ref} from "vue";
import {t} from "../../../lib/i18n.js";

const FEATURE_HINTS = [
  "已取消的派单可在原会话中回复，也可由监工介入唤醒",
  "拖输入框上沿可改变高度，双击恢复默认",
  "通过“图片/路径”选择文件后，任务目录内的相对路径会插入输入框",
  "截图可直接粘贴或拖入输入框，上传完成后随消息一并发送",
  "在工作进程会话中开启“监工介入”，消息将转由监工处理，工作进程不会收到",
  "“派单模型”选定后对之后的新派单持续生效，更换或清除后失效",
  "顶部的并行度与上下文数据可点击切换",
  "发消息可指定技能，作用于下一条派单，如“下一条派单加上 caveman 技能”",
  "消息卡片上的“#”可引用该条信息，引用随下一条消息一起发送",
  "“暂停”结束进程但保留并发名额，点“继续”从原会话恢复；“中断”直接结束该派单，不重派",
  "连续失败达到上限会停止并等待用户裁决，不再自动重派",
];
const HINT_INTERVAL_MS = 15000;

export function useFeatureHints() {
  const hintIdx = ref(0);
  let hintTimer = 0;

  const hintText = computed(() => t(FEATURE_HINTS[hintIdx.value % FEATURE_HINTS.length] || ""));

  onMounted(() => {
    if (FEATURE_HINTS.length < 2) return;
    hintTimer = window.setInterval(() => {
      hintIdx.value = (hintIdx.value + 1) % FEATURE_HINTS.length;
    }, HINT_INTERVAL_MS);
  });

  onUnmounted(() => {
    if (hintTimer) clearInterval(hintTimer);
    hintTimer = 0;
  });

  return {hintIdx, hintText};
}
