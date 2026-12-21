import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { backoffDelay, shouldTriggerSync, FOCUS_MIN_GAP_MS } from "../sync/reconnect";
import { useEventStore, setupFocusSync } from "../stores/eventStore";
import { syncExecutor } from "../sync/syncExecutor";
import * as api from "../lib/api";

// US-010：指数退避重连与焦点同步。
// WebSocket 用可控的 MockWebSocket 替换，时间用 fake timers 推进。

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  readyState = 0;
  url: string;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((msg: { data: string }) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const fetchMock = vi.fn(async (..._args: unknown[]) => ({
  ok: true,
  status: 200,
  json: async () => ({ version: 0, events: [] }),
  text: async () => "",
}));

beforeEach(() => {
  // fake-indexeddb 通过 setImmediate 调度事务，保持其正常运行。
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(new Date("2026-12-17T10:00:00Z"));
  MockWebSocket.instances = [];
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockClear();
  api.setServer("http://test.example");
  api.setToken("tok");
  useEventStore.getState().setUser({ id: "u1", username: "u", display_name: "U", timezone: "UTC", color: "#f00" });
  useEventStore.setState({
    syncEnabled: true,
    syncStatus: "synced",
    connectionState: "offline",
  });
});

afterEach(() => {
  // 清空重连定时器与 socket，避免跨用例泄漏。
  useEventStore.getState().disconnect();
  useEventStore.setState({ syncEnabled: false, currentUser: null, connectionState: "offline" });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("backoffDelay 退避序列", () => {
  it("1s 起步、倍率 2、30s 封顶（无抖动时精确可算）", () => {
    const rng = () => 0.5; // 抖动因子恰好为 1
    expect([0, 1, 2, 3, 4, 5, 6].map((a) => backoffDelay(a, rng))).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000,
    ]);
  });

  it("±20% 抖动落在 [0.8×, 1.2×] 区间内", () => {
    expect(backoffDelay(1, () => 0)).toBe(1600); // 2000 × 0.8
    expect(backoffDelay(1, () => 1)).toBe(2400); // 2000 × 1.2
    expect(backoffDelay(0, () => 0)).toBe(800);
    expect(backoffDelay(0, () => 1)).toBe(1200);
  });

  it("负数/非法 attempt 按首次（1s）处理", () => {
    expect(backoffDelay(-3, () => 0.5)).toBe(1000);
    expect(backoffDelay(0.9, () => 0.5)).toBe(1000);
  });
});

describe("shouldTriggerSync 5s 去重", () => {
  it("从未拉取过 → 触发", () => {
    expect(shouldTriggerSync(null, 1000)).toBe(true);
  });
  it("距上次不足 5s → 跳过；达到 5s → 触发", () => {
    expect(shouldTriggerSync(0, FOCUS_MIN_GAP_MS - 1)).toBe(false);
    expect(shouldTriggerSync(0, FOCUS_MIN_GAP_MS)).toBe(true);
    expect(shouldTriggerSync(0, FOCUS_MIN_GAP_MS + 9999)).toBe(true);
  });
});

describe("eventStore 连接状态迁移与重连", () => {
  it("syncNow 建立连接后进入 connecting；断开后进入 reconnecting 并按退避重连", async () => {
    await useEventStore.getState().syncNow();
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0].url).toContain("token=tok");
    expect(useEventStore.getState().connectionState).toBe("connecting");

    MockWebSocket.instances[0].onclose?.();
    expect(useEventStore.getState().syncStatus).toBe("offline");
    expect(useEventStore.getState().connectionState).toBe("reconnecting");

    // 首次退避在 [800, 1200]ms 内：500ms 时还没到，不应新建连接。
    vi.advanceTimersByTime(500);
    expect(MockWebSocket.instances).toHaveLength(1);
    // 推进到超过最大抖动上界（1200ms），重连必须已发生。
    vi.advanceTimersByTime(2000);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(useEventStore.getState().connectionState).toBe("connecting");
  });

  it("连接成功后状态转 online，且退避计数重置（再次断开仍按 ~1s 退避）", async () => {
    await useEventStore.getState().syncNow();
    await syncExecutor.drain();
    MockWebSocket.instances[0].onopen?.();
    await syncExecutor.drain();
    expect(useEventStore.getState().connectionState).toBe("online");

    MockWebSocket.instances[0].onclose?.();
    vi.advanceTimersByTime(700);
    expect(MockWebSocket.instances).toHaveLength(1); // attempt 重置 → 首次退避 ≥800ms
    vi.advanceTimersByTime(600);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it("手动 syncNow 并发调用时复用同一执行流，不产生并发拉取", async () => {
    await Promise.all([useEventStore.getState().syncNow(), useEventStore.getState().syncNow()]);
    // 两次 syncNow 合并为一次：只发生一次 pull 请求。
    const pulls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/sync/pull"));
    expect(pulls).toHaveLength(1);
  });
});

describe("焦点/可见性触发同步", () => {
  it("收到另一窗口的工作区通知，紧接着聚焦和恢复可见仍只发起一次同步", async () => {
    setupFocusSync();
    const spy = vi.spyOn(useEventStore.getState(), "syncNow").mockResolvedValue(undefined);
    window.dispatchEvent(new StorageEvent("storage", {
      key: "mincal_workspace_changed",
      newValue: JSON.stringify({scope: JSON.stringify([api.getServer(), "u1"]), revision: 2}),
    }));
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    await syncExecutor.drain();
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
  it("window focus 触发入队；5s 内重复触发被跳过；超过 5s 再次触发", async () => {
    useEventStore.setState({ syncEnabled: true });
    setupFocusSync(); // 重置去重时间戳并挂载监听
    const spy = vi
      .spyOn(useEventStore.getState(), "syncNow")
      .mockResolvedValue(undefined);

    window.dispatchEvent(new Event("focus"));
    await syncExecutor.drain();
    expect(spy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1000);
    window.dispatchEvent(new Event("focus"));
    await syncExecutor.drain();
    expect(spy).toHaveBeenCalledTimes(1); // 距上次不足 5s，跳过

    vi.advanceTimersByTime(FOCUS_MIN_GAP_MS);
    window.dispatchEvent(new Event("focus"));
    await syncExecutor.drain();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("visibilitychange 仅在变可见时触发", async () => {
    useEventStore.setState({ syncEnabled: true });
    setupFocusSync();
    const spy = vi
      .spyOn(useEventStore.getState(), "syncNow")
      .mockResolvedValue(undefined);

    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await syncExecutor.drain();
    expect(spy).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(FOCUS_MIN_GAP_MS);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await syncExecutor.drain();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
