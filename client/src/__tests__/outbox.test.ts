import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useEventStore } from "../stores/eventStore";
import * as outbox from "../sync/outbox";
import * as api from "../lib/api";

const draft = {
  title: "测试日程",
  start_time: "2027-02-12T10:00:00Z",
  end_time: "2027-02-12T11:00:00Z",
};

/** 跨一个宏任务，等 localCreate 自动触发的 syncNow 彻底跑完（微任务全部排空） */
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  outbox.setOutboxLimit(outbox.DEFAULT_OUTBOX_LIMIT);
  useEventStore.setState({ droppedCount: 0 });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("outbox 持久化与恢复（US-009）", () => {
  it("localCreate/localUpdate/localDelete 都写入 mincal_outbox", async () => {
    await useEventStore.getState().localCreate(draft);
    const id = useEventStore.getState().events[0].id;
    await useEventStore.getState().localUpdate(id, { title: "改名" });
    await useEventStore.getState().localDelete(id);
    const stored = JSON.parse(localStorage.getItem("mincal_outbox") || "{}");
    expect(stored.items.map((e: { op: string }) => e.op)).toEqual(["create", "update", "delete"]);
  });

  it("重启后（模块重新加载）未同步操作可从 localStorage 恢复", async () => {
    await useEventStore.getState().localCreate({ ...draft, title: "离线创建" });
    expect(outbox.countOutbox()).toBe(1);
    // 模拟重启：清掉模块缓存后重新加载，数据应仍从 localStorage 读回。
    vi.resetModules();
    const fresh = await import("../sync/outbox");
    const items = fresh.loadOutbox();
    expect(items).toHaveLength(1);
    expect((items[0].data as { title?: string }).title).toBe("离线创建");
    expect(items[0].op).toBe("create");
    expect(items[0].seq).toBe(1);
  });

  it("超上限时丢弃最旧并累计 dropped，store 暴露 droppedCount", async () => {
    outbox.setOutboxLimit(3);
    for (let i = 1; i <= 5; i++) {
      outbox.appendOutbox("update", { id: `e${i}`, title: `t${i}` });
    }
    expect(outbox.loadOutbox().map((e) => e.data.id)).toEqual(["e3", "e4", "e5"]);
    expect(outbox.getDroppedCount()).toBe(2);
    // store 侧：上限 1 时连续两次 localCreate，最旧一条被丢弃并计数。
    outbox.clearOutbox();
    useEventStore.setState({ droppedCount: 0 });
    outbox.setOutboxLimit(1);
    await useEventStore.getState().localCreate({ ...draft, title: "第一条" });
    await useEventStore.getState().localCreate({ ...draft, title: "第二条" });
    expect(outbox.countOutbox()).toBe(1);
    expect(outbox.getDroppedCount()).toBe(1);
    expect(useEventStore.getState().droppedCount).toBe(1);
    expect((outbox.loadOutbox()[0].data as { title?: string }).title).toBe("第二条");
  });

  it("默认上限为 1000", () => {
    expect(outbox.DEFAULT_OUTBOX_LIMIT).toBe(1000);
    expect(outbox.getOutboxLimit()).toBe(1000);
  });
});

describe("tombstone（US-009）", () => {
  it("localDelete 产生 {op:'delete', deleted:true} 记录", async () => {
    await useEventStore.getState().localCreate(draft);
    const id = useEventStore.getState().events[0].id;
    await useEventStore.getState().localDelete(id);
    const entry = outbox.loadOutbox().find((e) => e.op === "delete");
    expect(entry).toBeTruthy();
    expect(entry!.deleted).toBe(true);
    expect((entry!.data as { id?: string }).id).toBe(id);
  });

  it("localRestore 收到服务器覆盖时清除 tombstone 并恢复事件", async () => {
    await useEventStore.getState().localCreate(draft);
    const id = useEventStore.getState().events[0].id;
    await useEventStore.getState().localDelete(id);
    expect(useEventStore.getState().events).toHaveLength(0);
    // 服务器仍持有该事件：以服务器为准恢复本地。
    await useEventStore.getState().localRestore(id, {
      title: "服务器版标题",
      start_time: draft.start_time,
      end_time: draft.end_time,
      version: 3,
    });
    const event = useEventStore.getState().events.find((e) => e.id === id);
    expect(event).toBeTruthy();
    expect(event!.title).toBe("服务器版标题");
    expect(event!.version).toBe(3);
    expect(outbox.loadOutbox().some((e) => e.op === "delete" && (e.data as { id?: string }).id === id)).toBe(false);
  });
});

describe("冲突表 mincal_conflicts（US-009）", () => {
  it("push 返回 version 冲突时写入本地快照、服务器版本与时间戳", async () => {
    api.setServer("https://calendar.example.test");
    useEventStore.getState().setUser({
      id: "u1",
      username: "tester",
      display_name: "测试用户",
      timezone: "UTC",
      color: "blue",
    });
    vi.spyOn(api.sync, "push").mockResolvedValue({
      results: [{ id: "e1", status: "conflict", server_version: 7 }],
    });
    vi.spyOn(api.sync, "pull").mockResolvedValue({ events: [], version: 7 });
    vi.stubGlobal("WebSocket", class {
      readyState = 1;
      close() {}
    });
    await useEventStore.getState().localCreate(draft);
    await settle();
    const records = outbox.loadConflicts();
    expect(records).toHaveLength(1);
    expect(records[0].op).toBe("create");
    expect((records[0].localSnapshot as { title?: string }).title).toBe("测试日程");
    expect(records[0].serverSnapshot.version).toBe(7);
    expect(typeof records[0].at).toBe("number");
    expect(localStorage.getItem("mincal_conflicts")).toBeTruthy();
  });

  it("推送成功后从 outbox 出队；失败保留", async () => {
    api.setServer("https://calendar.example.test");
    useEventStore.getState().setUser({
      id: "u1",
      username: "tester",
      display_name: "测试用户",
      timezone: "UTC",
      color: "blue",
    });
    vi.stubGlobal("WebSocket", class {
      readyState = 1;
      close() {}
    });
    vi.spyOn(api.sync, "pull").mockResolvedValue({ events: [], version: 5 });
    // localCreate 自动触发首次推送：第一次返回 forbidden（失败保留）。
    vi.spyOn(api.sync, "push")
      .mockResolvedValueOnce({ results: [{ id: "e1", status: "forbidden" }] })
      .mockResolvedValue({ results: [{ id: "e1", status: "created", version: 5 }] });
    await useEventStore.getState().localCreate(draft);
    await settle();
    // 第一次推送失败：outbox 保留，等待重试。
    expect(outbox.countOutbox()).toBe(1);
    // 重试成功：推送成功的操作从 outbox 出队。
    await useEventStore.getState().syncNow();
    expect(outbox.countOutbox()).toBe(0);
  });
});