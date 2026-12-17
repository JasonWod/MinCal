// US-010：指数退避重连与焦点同步（S03+S04）。
//
// 本模块只放「可纯函数化」的部分，便于用 vitest + fake timers 验证：
//  - backoffDelay(attempt)：初始 1s、倍率 2、上限 30s、±20% 随机抖动；
//  - shouldTriggerSync(lastPullAt, now)：焦点/可见性触发的 5s 去重；
//  - attachFocusSync(onTrigger)：订阅 visibilitychange / window focus /
//    Tauri 窗口 focus，返回取消订阅函数。
// WebSocket 生命周期与 store 状态写入在 stores/eventStore.ts 中接线。

/** 同步连接状态（供托盘显示）。 */
export type ConnectionState = "connecting" | "online" | "offline" | "reconnecting";

const BACKOFF_BASE_MS = 1000;
const BACKOFF_FACTOR = 2;
const BACKOFF_MAX_MS = 30000;
const JITTER_RATIO = 0.2;

/**
 * 第 attempt 次重连前的等待毫秒数（attempt 从 0 开始）：
 * 1s → 2s → 4s → … → 30s 封顶，再叠加 ±20% 随机抖动。
 * rng 可注入以便测试确定性；默认 Math.random。
 */
export function backoffDelay(attempt: number, rng: () => number = Math.random): number {
  const base = Math.min(
    BACKOFF_BASE_MS * BACKOFF_FACTOR ** Math.max(0, Math.floor(attempt)),
    BACKOFF_MAX_MS
  );
  const jitter = 1 + (rng() * 2 - 1) * JITTER_RATIO; // [0.8, 1.2]
  return Math.round(base * jitter);
}

/** 焦点/可见性拉取的最小间隔：距上次不足 5s 的重复触发直接跳过。 */
export const FOCUS_MIN_GAP_MS = 5000;

/** 是否应触发一次同步拉取：从未拉取过，或距上次拉取 ≥ minGap。 */
export function shouldTriggerSync(
  lastPullAt: number | null,
  now: number,
  minGap: number = FOCUS_MIN_GAP_MS
): boolean {
  return lastPullAt === null || now - lastPullAt >= minGap;
}

function hasTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * 订阅「窗口重新获得焦点」信号：
 *  - document visibilitychange → 变可见时触发；
 *  - window focus；
 *  - Tauri 桌面端：getCurrentWindow().onFocusChanged（项目已有 @tauri-apps/api，
 *    动态 import + try/catch，纯浏览器环境静默跳过）。
 * 去重逻辑由调用方（eventStore）负责；返回取消订阅函数。
 */
export function attachFocusSync(onTrigger: () => void): () => void {
  const onVisibility = () => {
    if (document.visibilityState === "visible") onTrigger();
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", onTrigger);

  if (hasTauri()) {
    void import("@tauri-apps/api/window")
      .then((mod) =>
        mod.getCurrentWindow().onFocusChanged((evt) => {
          // Tauri v2 的事件回调收到 Event<T>，焦点状态在 payload 里。
          if (evt.payload) onTrigger();
        })
      )
      .catch(() => undefined);
  }

  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("focus", onTrigger);
  };
}