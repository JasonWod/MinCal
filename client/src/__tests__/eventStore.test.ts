import { describe, it, expect, vi } from "vitest";
import { useEventStore } from "../stores/eventStore";
import { getAllLocalEvents } from "../lib/localStore";
import { getPrefs } from "../lib/prefs";
import { resolveOwner } from "../lib/identity";
import * as api from "../lib/api";
import type { User } from "../lib/types";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
/** 等待 IndexedDB 的 fire-and-forget 写入落盘 */
async function flush(times = 10) {
  for (let i = 0; i < times; i++) await tick(5);
}

describe("eventStore 单机模式（无服务器、无账号）", async () => {
  it("localCreate 只写 owner_id，不再由客户端铸造署名（身份唯一来源）", async () => {
    await useEventStore.getState().localCreate({
      title: "评审会",
      start_time: "2026-10-26T02:00:00.000Z",
      end_time: "2026-10-26T03:00:00.000Z",
      visibility: "busy",
    });
    const s = useEventStore.getState();
    expect(s.events).toHaveLength(1);
    expect(s.events[0].title).toBe("评审会");
    expect(s.events[0].owner_id).toBe("local");
    // 客户端不再拼 owner_display_name。过去未登录时会把默认值「本地用户」
    // 一路写进云端，与真实账号并存成“两个成员”，正是割裂 bug 的成因。
    expect(s.events[0].owner_display_name).toBeUndefined();
    expect(s.events[0].version).toBe(1);

    // 显示名统一由身份层解析：自己的日程取 prefs.display_name
    const owner = resolveOwner(s.events[0], {
      users: s.users,
      selfId: s.selfId,
      localUser: s.localUser,
    });
    expect(owner.isSelf).toBe(true);
    expect(owner.name).toBe(getPrefs().display_name);
  });

  it("标题为空时回退为“新事件”，不会创建空条目", async () => {
    await useEventStore.getState().localCreate({
      title: "",
      start_time: "2026-10-26T02:00:00.000Z",
      end_time: "2026-10-26T03:00:00.000Z",
    });
    expect(useEventStore.getState().events[0].title).toBe("新事件");
  });

  it("未开启同步时，任何本地操作都不发起网络请求", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await useEventStore.getState().localCreate({
      title: "离线事件",
      start_time: "2026-10-26T02:00:00.000Z",
      end_time: "2026-10-26T03:00:00.000Z",
    });
    await useEventStore.getState().localUpdate(useEventStore.getState().events[0].id, { title: "改个名" });
    await useEventStore.getState().localDelete(useEventStore.getState().events[0].id);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("每次变更都同步落盘到 IndexedDB（重启后数据仍在）", async () => {
    await useEventStore.getState().localCreate({
      title: "需要持久化",
      start_time: "2026-10-26T02:00:00.000Z",
      end_time: "2026-10-26T03:00:00.000Z",
    });
    const id = useEventStore.getState().events[0].id;
    await flush();
    const stored = await getAllLocalEvents();
    expect(stored.map((e) => e.id)).toContain(id);
    expect(stored.find((e) => e.id === id)!.title).toBe("需要持久化");
  });

  it("localUpdate 递增 version、刷新 updated_at 并落盘", async () => {
    await useEventStore.getState().localCreate({
      title: "原名",
      start_time: "2026-10-26T02:00:00.000Z",
      end_time: "2026-10-26T03:00:00.000Z",
    });
    const id = useEventStore.getState().events[0].id;
    const before = useEventStore.getState().events[0];
    await useEventStore.getState().localUpdate(id, { title: "改名后", location: "会议室A" });
    const after = useEventStore.getState().events[0];

    expect(after.title).toBe("改名后");
    expect(after.location).toBe("会议室A");
    expect(after.version).toBe(before.version + 1);
    expect(after.created_at).toBe(before.created_at);

    await flush();
    const stored = await getAllLocalEvents();
    expect(stored.find((e) => e.id === id)!.title).toBe("改名后");
  });

  it("localUpdate 一个不存在的 id：安全无副作用，不抛异常", async () => {
    expect(() => useEventStore.getState().localUpdate("no-such-id", { title: "x" })).not.toThrow();
    expect(useEventStore.getState().events).toHaveLength(0);
  });

  it("localDelete 同时清掉内存与 IndexedDB", async () => {
    await useEventStore.getState().localCreate({
      title: "要删掉的",
      start_time: "2026-10-26T02:00:00.000Z",
      end_time: "2026-10-26T03:00:00.000Z",
    });
    const id = useEventStore.getState().events[0].id;
    await flush();
    await useEventStore.getState().localDelete(id);
    expect(useEventStore.getState().events).toHaveLength(0);
    await flush();
    const stored = await getAllLocalEvents();
    expect(stored.map((e) => e.id)).not.toContain(id);
  });

  it("开启同步后本地变更会推送到服务器队列", async () => {
    useEventStore.setState({ syncEnabled: true });
    const spy = vi.spyOn(useEventStore.getState(), "pushLocalChange").mockImplementation(() => {});
    await useEventStore.getState().localCreate({
      title: "同步事件",
      start_time: "2026-10-26T02:00:00.000Z",
      end_time: "2026-10-26T03:00:00.000Z",
    });
    expect(spy).toHaveBeenCalledWith("create", expect.objectContaining({ title: "同步事件" }));
  });

  it("修改显示名不会改变本机身份 id（selfId 始终 local，避免历史事件失去所有权）", async () => {
    useEventStore.getState().setLocalPrefs({ display_name: "张三" });
    const s = useEventStore.getState();
    expect(s.localUser.display_name).toBe("张三");
    expect(s.selfId).toBe("local");
  });
});

describe("eventStore 用户目录（日程归属可见性的数据来源）", () => {
  const me: User = {
    id: "uid-me",
    username: "alice",
    display_name: "爱丽丝",
    timezone: "Asia/Shanghai",
    color: "#FC5000",
  };
  const colleague: User = {
    id: "uid-bob",
    username: "bob",
    display_name: "鲍勃",
    timezone: "Asia/Shanghai",
    color: "#524AE9",
  };

  const reset = () =>
    useEventStore.setState({
      users: [],
      currentUser: null,
      syncEnabled: false,
      syncStatus: "local",
    });

  it("单机模式：refreshUsers 绝不发网络请求", async () => {
    reset();
    const spy = vi.spyOn(api.users, "list");
    await useEventStore.getState().refreshUsers();
    expect(spy).not.toHaveBeenCalled();
    expect(useEventStore.getState().users).toEqual([]);
  });

  it("已连接：拉取并写入目录", async () => {
    reset();
    useEventStore.setState({ syncEnabled: true, currentUser: me });
    vi.spyOn(api.users, "list").mockResolvedValue([me, colleague]);
    await useEventStore.getState().refreshUsers();
    expect(useEventStore.getState().users.map((u) => u.id)).toEqual(["uid-me", "uid-bob"]);
  });

  it("自己不在服务端目录里时保底补入，避免自己的日程显示成“未知同事”", async () => {
    reset();
    useEventStore.setState({ syncEnabled: true, currentUser: me });
    vi.spyOn(api.users, "list").mockResolvedValue([colleague]);
    await useEventStore.getState().refreshUsers();
    const ids = useEventStore.getState().users.map((u) => u.id);
    expect(ids).toContain("uid-me");
    expect(ids).toContain("uid-bob");
  });

  it("目录拉取失败：保留旧名单，不清空、不改变同步状态", async () => {
    reset();
    useEventStore.setState({ syncEnabled: true, currentUser: me, users: [colleague] });
    vi.spyOn(api.users, "list").mockRejectedValue(new Error("network down"));
    await expect(useEventStore.getState().refreshUsers()).resolves.toBeUndefined();
    expect(useEventStore.getState().users).toEqual([colleague]);
    expect(useEventStore.getState().syncStatus).toBe("local");
  });

  it("断开同步后清空目录，不再沿用上一个账号可见的同事名单", () => {
    reset();
    useEventStore.setState({ syncEnabled: true, currentUser: me, users: [me, colleague] });
    useEventStore.getState().disconnect();
    expect(useEventStore.getState().users).toEqual([]);
    expect(useEventStore.getState().currentUser).toBeNull();
  });
});

describe("身份唯一来源：登录固化 selfId，不再出现“同一人被当成两个成员”", () => {
  const realUser: User = {
    id: "uid-real",
    username: "carol",
    display_name: "卡罗尔",
    timezone: "Asia/Shanghai",
    color: "#19A755",
  };

  it("登录前以占位身份写下的日程，登录后被重新绑回真身", async () => {
    // 复现托盘窗口的时序：me() 尚未返回，本机身份仍是占位 "local"
    localStorage.setItem(
      "mincal_prefs",
      JSON.stringify({ id: "local", display_name: "本地用户", color: "#FC5000" })
    );
    useEventStore.setState({
      currentUser: null,
      selfId: "local",
      localUser: getPrefs(),
      users: [],
      events: [],
    });

    // 托盘此刻创建日程：过去会盖上 owner_id="local" 与默认署名「本地用户」
    await useEventStore.getState().localCreate({
      title: "托盘里写的日程",
      start_time: "2026-10-26T02:00:00.000Z",
      end_time: "2026-10-26T03:00:00.000Z",
    });
    const createdId = useEventStore.getState().events[0].id;
    expect(useEventStore.getState().events[0].owner_id).toBe("local");

    // 登录成功：身份固化为服务端账号
    useEventStore.getState().setUser(realUser);
    await flush();

    const s = useEventStore.getState();
    // selfId 由 prefs 唯一决定，两个窗口与重启后都算出同一个值
    expect(s.selfId).toBe("uid-real");
    expect(getPrefs().id).toBe("uid-real");

    // 核心回归：占位身份写的日程被绑回真身，不再显示成另一位成员
    const ev = s.events.find((e) => e.id === createdId)!;
    expect(ev.owner_id).toBe("uid-real");
    const owner = resolveOwner(ev, { users: s.users, selfId: s.selfId, localUser: s.localUser });
    expect(owner.isSelf).toBe(true);
  });
});

