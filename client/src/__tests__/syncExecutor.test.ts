import { describe, it, expect, vi, beforeEach } from "vitest";
import { syncExecutor, useSyncExecutorStore } from "../sync/syncExecutor";
import { useEventStore } from "../stores/eventStore";

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  useSyncExecutorStore.setState({ pending: 0, running: false, lastError: null, lastDoneAt: null });
  useEventStore.setState({ events: [], syncEnabled: false });
});

describe("syncExecutor 串行执行", () => {
  it("任务按入队顺序完成，即使先提交的任务耗时更长", async () => {
    const order: string[] = [];
    // 先提交一个慢任务，再提交一个快任务：快的必须等慢的完成。
    const slow = syncExecutor.enqueue(async () => { await tick(30); order.push("slow"); });
    const fast = syncExecutor.enqueue(async () => { order.push("fast"); });
    await Promise.all([slow, fast]);
    expect(order).toEqual(["slow", "fast"]);
  });

  it("并发提交 N 个任务时任意时刻最多一个在运行，且全部完成", async () => {
    let active = 0;
    let maxActive = 0;
    const done: number[] = [];
    const tasks = Array.from({ length: 8 }, (_, i) =>
      syncExecutor.enqueue(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await tick(i % 2 === 0 ? 10 : 1);
        done.push(i);
        active -= 1;
      })
    );
    await Promise.all(tasks);
    expect(maxActive).toBe(1);
    expect(done).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(syncExecutor.getState().pending).toBe(0);
    expect(syncExecutor.getState().running).toBe(false);
  });

  it("错误隔离：某个任务失败不阻塞后续任务，错误写入 lastError", async () => {
    const ran: string[] = [];
    const failing = syncExecutor.enqueue(async () => {
      ran.push("fail");
      throw new Error("boom");
    });
    const next = syncExecutor.enqueue(async () => { ran.push("next"); });
    await expect(failing).rejects.toThrow("boom");
    await next;
    expect(ran).toEqual(["fail", "next"]);
    const state = syncExecutor.getState();
    expect(state.lastError).toBe("boom");
    expect(state.lastDoneAt).toBeGreaterThan(0);
    expect(state.pending).toBe(0);
    expect(state.running).toBe(false);
  });

  it("状态暴露：getState/subscribe 反映 pending/running/lastError/lastDoneAt", async () => {
    const initial = syncExecutor.getState();
    expect(initial).toMatchObject({ pending: 0, running: false, lastError: null, lastDoneAt: null });

    const seen: number[] = [];
    const unsub = syncExecutor.subscribe((s) => seen.push(s.pending));
    const p1 = syncExecutor.enqueue(async () => { await tick(5); });
    const p2 = syncExecutor.enqueue(async () => {});
    // 提交两个任务后，pending 应先随入队递增。
    expect(syncExecutor.getState().pending).toBe(2);
    await Promise.all([p1, p2]);
    unsub();
    expect(syncExecutor.getState().pending).toBe(0);
    expect(syncExecutor.getState().lastDoneAt).not.toBeNull();
    expect(seen).toContain(2);
    expect(seen[seen.length - 1]).toBe(0);
  });
});

describe("eventStore 经执行器串行化本地变更", () => {
  const mkEvent = (title: string) => ({
    title,
    start_time: "2026-12-17T02:00:00.000Z",
    end_time: "2026-12-17T03:00:00.000Z",
  });

  it("同一事件连续两次 update 按入队顺序生效，version 递增不互相覆盖", async () => {
    await useEventStore.getState().localCreate(mkEvent("v1"));
    const id = useEventStore.getState().events[0].id;
    // 不 await，连续提交两次 update：必须按入队顺序串行执行。
    const u1 = useEventStore.getState().localUpdate(id, { title: "v2" });
    const u2 = useEventStore.getState().localUpdate(id, { title: "v3" });
    await Promise.all([u1, u2]);
    const event = useEventStore.getState().events[0];
    expect(event.title).toBe("v3");
    expect(event.version).toBe(3); // create=1，两次 update 依次 +1
  });

  it("localDelete 后队列中的 update 安全落空，不抛异常", async () => {
    await useEventStore.getState().localCreate(mkEvent("临时"));
    const id = useEventStore.getState().events[0].id;
    const d = useEventStore.getState().localDelete(id);
    const u = useEventStore.getState().localUpdate(id, { title: "迟到的修改" });
    await Promise.all([d, u]);
    expect(useEventStore.getState().events).toHaveLength(0);
    expect(syncExecutor.getState().lastError).toBeNull();
  });

  it("localRestore 回写服务器确认的版本", async () => {
    await useEventStore.getState().localCreate(mkEvent("原名"));
    const id = useEventStore.getState().events[0].id;
    await useEventStore.getState().localRestore(id, { title: "服务器名", version: 7 });
    const event = useEventStore.getState().events[0];
    expect(event.title).toBe("服务器名");
    expect(event.version).toBe(7);
  });

  it("pushLocalChange 的同步副作用经执行器入队后仍被调用", async () => {
    useEventStore.getState().setUser({ id: "u1", display_name: "U", username: "u", timezone: "UTC", color: "blue" });
    const spy = vi
      .spyOn(useEventStore.getState(), "pushLocalChange")
      .mockImplementation(() => {});
    await useEventStore.getState().localCreate(mkEvent("同步事件"));
    await syncExecutor.drain();
    expect(spy).toHaveBeenCalledWith("create", expect.objectContaining({ title: "同步事件" }));
    useEventStore.setState({ syncEnabled: false });
  });
});
