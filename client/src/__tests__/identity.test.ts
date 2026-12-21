import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { displayNameFor, isPlaceholderName, registrationDisplayName } from "../lib/identity";
import { getPrefs, PREFS_KEY, savePrefs } from "../lib/prefs";
import { getAllLocalEvents, LOCAL_SCOPE, putLocalEvent } from "../lib/localStore";
import type { EventItem, SyncResult, User } from "../lib/types";
import { accountScope, changeOutbox, queued, readOutbox } from "../sync/outbox";
import { applyPull, chooseVersion } from "../sync/changes";
import { syncExecutor } from "../sync/syncExecutor";
import { disconnectWS, setupFocusSync, useEventStore } from "../stores/eventStore";

const server = "https://calendar.example.test";
const user: User = { id: "u1", username: "li", display_name: "小李", timezone: "UTC", color: "#10B981" };
const scope = accountScope(server, user.id);
const event: EventItem = {
  id: "e1", title: "内容", owner_id: user.id, owner_display_name: "本地用户", version: 2,
  start_time: "2026-12-16T03:00:00Z", end_time: "2026-12-16T03:30:00Z", all_day: false,
  visibility: "busy", created_at: "2026-11-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z",
};
const state = useEventStore.getState;
const binding = "mincal_bound_account";
const draft = { title: event.title, start_time: event.start_time, end_time: event.end_time };
const ignore = () => {};
beforeEach(() => {
  api.setServer(server);
  vi.spyOn(api, "getToken").mockReturnValue("");
  vi.spyOn(api.sync, "pull").mockResolvedValue({ events: [], version: 0 });
  vi.spyOn(api.sync, "push").mockRejectedValue(new Error("离线"));
});
afterEach(async () => {
  await syncExecutor.drain();
  disconnectWS();
  vi.restoreAllMocks();
});

describe("署名来源", () => {
  it("统一旧版占位值，保留真实自定义姓名", () => {
    for (const name of ["我", "", "  ", "本地账号", " 本地用户 ", "本地账户"]) {
      expect(isPlaceholderName(name)).toBe(true);
      expect(displayNameFor({ ...user, display_name: name })).toBe("li");
      localStorage.setItem(PREFS_KEY, JSON.stringify({ display_name: name }));
      expect(getPrefs().display_name).toBe("我");
    }
    expect(displayNameFor({ ...user, display_name: " 李同学 " })).toBe("李同学");
    expect(isPlaceholderName("我们")).toBe(false);
  });

  it("注册可以使用手填姓名，断开后不会把上一个账号的名字带给新用户", async () => {
    expect(registrationDisplayName(getPrefs(), "new")).toBe("new");
    state().setLocalPrefs({ display_name: "手填" });
    expect(registrationDisplayName(getPrefs(), "new")).toBe("手填");
    state().setUser(user);
    await state().disconnect();
    expect(state().localUser.display_name).toBe("小李");
    expect(registrationDisplayName(savePrefs({ color: "red", display_name: "小李" }), "new")).toBe("new");
    state().setLocalPrefs({ display_name: "张三" });
    expect(registrationDisplayName(getPrefs(), "new")).toBe("张三");
  });

  it("旧本机日程与断开后新建的日程都使用本人名字，不改账号归属和版本", async () => {
    await putLocalEvent({ ...event, owner_id: LOCAL_SCOPE });
    state().setUser(user);
    await state().disconnect();
    await state().localCreate(draft);
    const saved = await getAllLocalEvents();
    expect(saved).toHaveLength(2);
    expect(saved.every((e) => e.owner_id === "local" && e.owner_display_name === "小李")).toBe(true);
    expect(saved.find((e) => e.id === event.id)).toEqual({ ...event, owner_id: "local", owner_display_name: "小李" });
    expect((await readOutbox(LOCAL_SCOPE)).pending).toHaveLength(0);
  });
});

describe("本机日程归入账号", () => {
  it("仅迁入尚存的本机日程，每项仅上传最新内容一次，断网切换账号后保留原队列", async () => {
    await putLocalEvent({ ...event, owner_id: "another" });
    await state().localCreate({ ...draft, visibility: "private", color: "red" });
    const id = state().events[0].id;
    await state().localUpdate(id, { title: "最新标题" });
    await state().localCreate(draft);
    await state().localDelete(state().events.find(e => e.id !== id)!.id);
    state().setUser(user);
    expect(await state().importLocalEvents()).toBe(1);
    expect(await state().importLocalEvents()).toBe(0);
    await state().syncNow();
    expect(state().events[0]).toMatchObject({ id, title: "最新标题", owner_id: user.id, owner_color: user.color,
      owner_display_name: user.display_name, version: 1, visibility: "private", color: "red" });
    expect((await readOutbox(scope)).pending).toMatchObject([{ op: "create", data: { id, title: "最新标题", visibility: "private" } }]);
    expect(await getAllLocalEvents()).toMatchObject([{ owner_id: "another" }]);
    state().setUser({ ...user, id: "other" });
    expect(await state().importLocalEvents()).toBe(0);
    expect(state().events).toEqual([]);
    state().setUser(user);
    await state().refreshWorkspace();
    expect(state().pendingCount).toBe(1);
  });

  it("账号切换使排队中的迁入失效，原数据保留", async () => {
    await state().localCreate(draft);
    state().setUser(user);
    const transfer = state().importLocalEvents();
    state().setUser({ ...user, id: "other" });
    await expect(transfer).rejects.toThrow("账号");
    expect(await getAllLocalEvents()).toHaveLength(1);
    expect((await readOutbox(scope)).pending).toHaveLength(0);
  });
});

describe("资料变更与增量同步", () => {
  it("身份验证前离线冷启动修正本地占位名，重新验证同一账号后采用有效姓名", async () => {
    localStorage.setItem(binding, JSON.stringify({ server, user: { ...user, display_name: "本地账户" } }));
    await changeOutbox(scope, (w) => { w.events.set(event.id, event); }, ignore);
    vi.mocked(api.getToken).mockReturnValue("mock");
    const me = vi.spyOn(api.auth, "me").mockRejectedValueOnce(new Error("offline")).mockResolvedValue(user);
    await state().init();
    await state().syncNow();
    expect(state().events[0].owner_display_name).toBe("li");
    expect(state().localUser.display_name).toBe("li");
    vi.mocked(api.getToken).mockReturnValue("");
    await state().syncNow();
    expect(me).toHaveBeenCalledTimes(2);
    expect(state().events[0].owner_display_name).toBe("小李");
    expect((await readOutbox(scope)).events.get(event.id)?.owner_display_name).toBe("小李");
    expect(JSON.parse(localStorage.getItem(binding)!).user.display_name).toBe("小李");
  });

  it("空增量也能更新本人和忙碌同事的旧署名，事件正文、时间和版本不动", async () => {
    state().setUser(user);
    const other = { ...event, id: "e2", owner_id: "u2", owner_display_name: undefined, title: "Busy" };
    await changeOutbox(scope, (w) => {
      w.events.set(event.id, event);
      w.events.set(other.id, other);
      w.version = 42;
    }, ignore);
    vi.mocked(api.sync.pull).mockResolvedValue({
      version: 42, events: [], current_user: { ...user, display_name: "李扬" }, owner_names: { u1: "李扬", u2: "同事" },
      owner_colors: { u2: "#EC4899" },
    });
    await state().syncNow();
    expect(api.sync.pull).toHaveBeenCalledWith(42);
    expect(state().currentUser?.display_name).toBe("李扬");
    expect(state().localUser.display_name).toBe("李扬");
    const saved = await readOutbox(scope);
    expect(saved.events.get(event.id)).toEqual({ ...event, owner_display_name: "李扬", owner_color: user.color });
    expect(saved.events.get(other.id)).toEqual({ ...other, owner_display_name: "同事", owner_color: "#EC4899" });
    expect(saved.pending).toHaveLength(0);
    expect(saved.version).toBe(42);
    const before = saved.revision;
    await state().syncNow();
    expect((await readOutbox(scope)).revision).toBe(before);
  });

  it("同账号修改姓名不清空草稿或待传操作，旧署名快照仍可安全保存", async () => {
    state().setUser(user);
    await state().localCreate(draft);
    await state().syncNow();
    const [opened] = state().events;
    const before = await readOutbox(scope);
    state().setUser({ ...user, display_name: "李扬" });
    expect(state().events[0]).toEqual({ ...opened, owner_display_name: "李扬" });
    expect(state().pendingCount).toBe(1);
    expect((await readOutbox(scope)).pending).toEqual(before.pending);
    await state().localUpdate(opened.id, { title: "新标题" }, opened);
    await state().syncNow();
    expect(state().events[0]).toMatchObject({ title: "新标题", owner_display_name: "李扬" });
    expect(state().pendingCount).toBe(2);
  });

  it("同账号跨窗更新期间，过期的拉取响应不能覆盖新姓名", async () => {
    setupFocusSync();
    state().setUser(user);
    await state().localRestore(event.id, { ...event });
    let finish!: (response: SyncResult) => void;
    vi.mocked(api.sync.pull).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const sync = state().syncNow();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    const oldValue = localStorage.getItem(binding);
    const newValue = JSON.stringify({ server, user: { ...user, display_name: "李扬" } });
    localStorage.setItem(binding, newValue);
    window.dispatchEvent(new StorageEvent("storage", { key: binding, oldValue, newValue }));
    expect(state().sessionChanged).toBe(false);
    expect(state().events[0].owner_display_name).toBe("李扬");
    finish({ events: [event], version: 3, current_user: user, owner_names: { u1: "小李" } });
    await sync;
    expect(state().currentUser?.display_name).toBe("李扬");
    expect(state().version).toBe(3);
    expect((await readOutbox(scope)).events.get(event.id)?.owner_display_name).toBe("李扬");
  });

  it("只更新旧操作、冲突两侧的署名，不影响原冲突的解决", async () => {
    const entry = queued("update", { id: event.id, version: 1, owner_display_name: "本地用户" });
    const conflict = { id: event.id, op: entry.op, server_version: 3, at: 123,
      localSnapshot: event, serverSnapshot: { ...event, title: "服务器", version: 3 } };
    await changeOutbox(scope, (w) => {
      w.events.set(event.id, event);
      w.pending.push(entry);
      w.conflicts.push(conflict);
      applyPull(w, { version: 7, events: [], owner_names: {u1: "李扬"} }, user.id);
    }, ignore);
    const saved = await readOutbox(scope);
    expect(saved.pending[0]).toMatchObject({ opId: entry.opId, data: { version: 1, owner_display_name: "李扬" } });
    expect(saved.conflicts[0].localSnapshot.owner_display_name).toBe("李扬");
    expect(saved.conflicts[0].serverSnapshot.owner_display_name).toBe("李扬");
    await changeOutbox(scope, (w) => chooseVersion(w, conflict, "server"), ignore);
    expect((await readOutbox(scope)).events.get(event.id)?.title).toBe("服务器");
  });
});
