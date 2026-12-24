/**
 * 对话实时正文的纯换算：服务端还在推、消息流里还没有这条消息时，先占一行显示。
 *
 * 键是会话键，值是一条待落成的消息 `{id, role, text, at}`。编号由服务端首帧给出，
 * 落成后的消息用同一个编号，界面据此不让位重复显示。
 * 动作轮的正文会被并进指令卡，收尾时另记本轮用户消息号 `turn`，等带同值的卡片到达再撤行，
 * 界面表现为该位置换成卡片，正文不会先消失再出现。
 */

/**
 * 写入实时正文。内容没变时原样返回，避免每一帧都换对象触发整条消息流重渲染。
 * 只有取得编号与正文才写：编号缺失时这一行无法与落成后的消息对上，宁可不显示。
 */
export function putLive(map, key, live) {
  const k = String(key || "");
  const one = {
    id: String(live?.id || ""),
    role: live?.role === "worker" ? "worker" : "supervisor",
    text: String(live?.text || ""),
    at: String(live?.at || ""),
  };
  if (!k || !one.id || !one.text) return map;
  const cur = map[k];
  if (cur && !cur.turn && cur.id === one.id && cur.role === one.role && cur.text === one.text) return map;
  // 时间取这条实时正文出现的那一刻，打字过程中不跟着每帧刷新。
  return {...map, [k]: {...one, at: cur?.at || one.at}};
}

/**
 * 收尾定稿：普通轮用最终正文覆盖（与实时正文只差末尾的状态后缀），
 * 动作轮保留已显示的正文并记下本轮用户消息号（turn），卡片带同值时让位；两处都不换编号，打字机不会重打。
 */
export function settleLive(map, key, args = {}) {
  const k = String(key || "");
  const cur = map[k];
  if (!cur) return map;
  const turn = String(args.turn || "");
  const text = String(args.text || cur.text || "");
  return {...map, [k]: {...cur, text, ...(turn ? {turn} : {})}};
}

// 撤掉某条实时正文（已经落成消息、换成卡片，或本轮失败）。
export function dropLive(map, key) {
  const k = String(key || "");
  if (!(k in map)) return map;
  const next = {...map};
  delete next[k];
  return next;
}

/**
 * 动作轮等卡超时兜底：消息流里始终没有带本轮 turn 的卡片时撤掉实时行，
 * 避免卡片未落成或未投影到当前会话时气泡一直留在末尾。
 */
export function dropWaitingTurn(map, key, turn, messages) {
  const k = String(key || "");
  const want = String(turn || "");
  const cur = map[k];
  if (!cur || !want || cur.turn !== want) return map;
  if ((messages || []).some((m) => String(m?.turn ?? "") === want)) return map;
  return dropLive(map, k);
}
