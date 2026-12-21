import { create, type StoreApi, type UseBoundStore } from "zustand";
import { isOwnerOf } from "../lib/eventUtils";
import type { EventItem, User, SyncStatus } from "../lib/types";
import type { LocalPrefs } from "../lib/prefs";
import { getPrefs, PREFS_KEY, savePrefs } from "../lib/prefs";
import { displayNameFor } from "../lib/identity";
import { LOCAL_SCOPE } from "../lib/localStore";
import * as api from "../lib/api";
import { syncIdentityQuery } from "../lib/workspace";
import {
  accountScope, changeOutbox, getDroppedCount, queued, readOutbox, WORKSPACE_CHANGE,
  type ChangeOp, type ConflictRecord, type OutboxEntry, type Workspace,
} from "../sync/outbox";
import {
  acknowledge, applyOwnerNames, applyPull, chooseVersion, eventFields, hasRemote, sameEvent, validRange,
} from "../sync/changes";
import { backoffDelay, shouldTriggerSync, attachFocusSync, type ConnectionState } from "../sync/reconnect";

export type SyncConflict = ConflictRecord;
interface EventStore {
  events: EventItem[];
  localUser: LocalPrefs;
  selfId: string;
  currentUser: User | null;
  syncEnabled: boolean;
  syncStatus: SyncStatus;
  connectionState: ConnectionState;
  pendingCount: number;
  syncError: string | null;
  conflicts: SyncConflict[];
  droppedCount: number;
  lastSyncAt: number | null;
  version: number;
  initialized: boolean;

  init: () => Promise<void>;
  setEvents: (events: EventItem[]) => void;
  addEvent: (event: EventItem) => void;
  updateEvent: (event: EventItem) => void;
  deleteEvent: (id: string) => void;
  setUser: (user: User | null) => void;
  setLocalPrefs: (partial: Partial<LocalPrefs>) => void;
  setSyncEnabled: (b: boolean) => void;
  setSyncStatus: (status: SyncStatus) => void;
  setConnectionState: (state: ConnectionState) => void;
  setVersion: (v: number) => void;
  setPendingCount: (n: number) => void;
  importLocalEvents: () => Promise<number>;
  localCreate: (data: Record<string, unknown>) => Promise<void>;
  localUpdate: (id: string, data: Record<string, unknown>, expected?: EventItem) => Promise<void>;
  localDelete: (id: string, expected?: EventItem) => Promise<void>;
  localRestore: (id: string, data: Record<string, unknown>) => Promise<void>;
  syncNow: () => Promise<void>;
  doPull: () => Promise<void>;
  pushLocalChange: (op: ChangeOp, data: Record<string, unknown>) => void;
  resolveConflict: (action: "mine" | "server", expected?: ConflictRecord) => Promise<void>;
  refreshWorkspace: () => Promise<void>;
  sessionChanged: boolean;
  disconnect: () => Promise<void>;
}

const BOUND = "mincal_bound_account";
let ws: WebSocket | null = null;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let reconnectAttempt = 0;
let initStarted = false;
let syncInFlight: Promise<void> | null = null;
let dirty = false;
let focusSyncAttached = false;
let lastFocusPullAt: number | null = null;
let generation = 0;
let accountChanged = false;

function normalizedUser(user: User): User {
  return { ...user, display_name: displayNameFor(user) };
}

function boundUser(raw?: string | null): User | null {
  try {
    if (raw === undefined) raw = localStorage.getItem(BOUND);
    const binding = JSON.parse(raw || "null");
    return binding?.server === api.getServer() && binding.user?.id ? normalizedUser(binding.user) : null;
  } catch { return null; }
}

function rememberProfile(user: User): LocalPrefs {
  const prefs = getPrefs();
  if (prefs.display_name_source === "account" && prefs.display_name === user.display_name && prefs.color === user.color) return prefs;
  const localUser: LocalPrefs = { ...prefs, display_name: user.display_name, color: user.color, display_name_source: "account" };
  // 同步资料可在下次启动或联网后重新获取。偏好空间不足时仍要让本机日历可读。
  try { return savePrefs(localUser); }
  catch { return localUser; }
}

function myName(state: EventStore) {
  return state.currentUser ? displayNameFor(state.currentUser) : state.localUser.display_name;
}

function sameProfile(a?: User | null, b?: User | null) {
  return a?.id === b?.id && a?.display_name === b?.display_name && a?.color === b?.color;
}

function withMyProfile(events: EventItem[], selfId: string, name: string, color?: string) {
  return events.map((e) => e.owner_id === selfId &&
    (e.owner_display_name !== name || (color && e.owner_color !== color))
    ? { ...e, owner_display_name: name, ...(color && { owner_color: color }) } : e);
}

function scopeOf(state: EventStore): string {
  return accountScope(api.getServer(), state.selfId);
}

function guard() {
  const state = useEventStore.getState();
  const server = api.getServer();
  const scope = scopeOf(state);
  const epoch = generation;
  // 只比较身份，不比较整个资料。改名不能使正在保存的草稿或回执失效。
  const binding = boundUser()?.id;
  const active = () => !accountChanged && generation === epoch && server === api.getServer() &&
    scopeOf(useEventStore.getState()) === scope && boundUser()?.id === binding &&
    (scope === LOCAL_SCOPE || binding === state.selfId);
  return {
    scope, active, state,
    check: () => { if (!active()) throw new Error("登录账号或服务器已改变，请重新打开日程"); },
  };
}

function publish(workspace: Workspace) {
  const state = useEventStore.getState();
  if (scopeOf(state) !== workspace.scope) return;
  const { conflicts, version, pending, events } = workspace;
  useEventStore.setState({
    events: withMyProfile(Array.from(events.values()), state.selfId, myName(state), state.currentUser?.color),
    version,
    conflicts,
    pendingCount: pending.length,
    ...(conflicts.length ? { syncStatus: "conflict" as const } : {}),
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "请检查存储空间后重试";
}

function storageError(error: unknown) {
  useEventStore.setState({ syncStatus: "error", syncError: "本地存储失败，未推进同步进度。" + errorMessage(error) });
}

async function refreshWorkspace(repairName = false) {
  const ctx = guard();
  try {
    // 常规聚焦仅需读修订号。登录、启动或改名再校正旧缓存，并与本机编辑串行。
    let workspace!: Workspace;
    if (repairName) {
      await changeOutbox(ctx.scope, (draft) => {
        ctx.check();
        const state = useEventStore.getState();
        applyOwnerNames(draft, { [state.selfId]: myName(state) },
          state.currentUser ? { [state.selfId]: state.currentUser.color } : {});
      }, (next) => { workspace = next; });
    } else {
      workspace = await readOutbox(ctx.scope);
    }
    if (!ctx.active()) return;
    publish(workspace);
    const state = useEventStore.getState();
    if (state.syncEnabled && !syncInFlight && state.syncStatus !== "offline" && state.syncStatus !== "error") {
      useEventStore.setState({
        syncStatus: workspace.conflicts.length ? "conflict" : workspace.pending.length ? "syncing" : "synced",
      });
    }
  } catch (error) {
    if (ctx.active()) storageError(error);
  }
}

function localChange(
  op: ChangeOp, id: string, data: Record<string, unknown>, expected?: EventItem
) {
  const ctx = guard();
  const { selfId } = ctx.state;
  let change: OutboxEntry | undefined;
  return changeOutbox(ctx.scope, (draft) => {
    ctx.check();
    change = undefined;
    const existing = draft.events.get(id);
    if (op !== "create") {
      if (!existing) {
        if (expected || useEventStore.getState().events.some((e) => e.id === id)) throw new Error("日程已被删除，无法保存修改");
        return;
      }
      if (!isOwnerOf(existing, selfId)) throw new Error("仅创建者可以修改或删除日程");
      if (expected && !sameEvent(existing, expected)) throw new Error("日程已更新，请核对最新内容后保存");
    }
    if (op === "delete") {
      draft.events.delete(id);
      change = queued(op, { id, version: existing!.version });
    } else {
      const now = new Date().toISOString();
      const event: EventItem = {
        ...existing, ...data,
        id,
        owner_id: existing?.owner_id ?? selfId,
        owner_display_name: myName(useEventStore.getState()),
        owner_color: useEventStore.getState().currentUser?.color,
        title: String(data.title ?? existing?.title ?? "").trim() || "新事件",
        start_time: (data.start_time ?? existing?.start_time) as string,
        end_time: (data.end_time ?? existing?.end_time) as string,
        visibility: (data.visibility as EventItem["visibility"]) || existing?.visibility || "busy",
        all_day: Boolean(data.all_day ?? existing?.all_day),
        created_at: existing?.created_at || now,
        updated_at: now,
        version: (existing?.version ?? 0) + 1,
      };
      validRange(event);
      draft.events.set(id, event);
      change = queued(op, op === "create"
        ? { ...eventFields(event), id }
        : { ...data, id, version: existing!.version });
    }
    if (ctx.scope !== LOCAL_SCOPE) {
      draft.pending.push(change);
      draft.conflicts = draft.conflicts.map((c) => c.id !== id ? c :
        { ...c, localSnapshot: draft.events.get(id) ?? { id, deleted: true } });
    }
  }, (workspace) => {
    if (!ctx.active()) return;
    publish(workspace);
    if (change && ctx.state.syncEnabled && ctx.scope !== LOCAL_SCOPE) {
      ctx.state.pushLocalChange(op, change.data);
    }
  }).catch(async (error) => {
    if (ctx.active()) await refreshWorkspace();
    throw error;
  });
}

export const useEventStore: UseBoundStore<StoreApi<EventStore>> = create<EventStore>((set, get) => {
  const initialPrefs = getPrefs();
  return {
    events: [], localUser: initialPrefs, selfId: initialPrefs.id, currentUser: null,
    syncEnabled: false, syncStatus: "local", connectionState: "offline",
    pendingCount: 0, syncError: null, conflicts: [], droppedCount: getDroppedCount(),
    lastSyncAt: null, version: 0, initialized: false, sessionChanged: false,

    init: async () => {
      if (initStarted) return;
      initStarted = true;
      const enabled = !!(api.getToken() && api.getServer().trim());
      // 离线冷启动时沿用最后一次确认的账号。未知账号只写本机，不自动迁入。
      const user = enabled ? boundUser() : null;
      confirmAccount = enabled;
      set({
        selfId: user?.id || initialPrefs.id, currentUser: user, syncEnabled: enabled,
        localUser: user ? rememberProfile(user) : getPrefs(),
      });
      await refreshWorkspace(true);
      setupFocusSync();
      set({ initialized: true });
      if (enabled) void get().syncNow();
    },
    refreshWorkspace,
    setEvents: (events) => set({ events }),
    addEvent: (event) => set((s) => ({ events: [...s.events, event] })),
    updateEvent: (event) => set((s) => ({ events: s.events.map((e) => e.id === event.id ? event : e) })),
    deleteEvent: (id) => set((s) => ({ events: s.events.filter((e) => e.id !== id) })),
    setUser: (value) => {
      const user = value && normalizedUser(value);
      const sameAccount = !accountChanged && user && get().currentUser?.id === user.id && boundUser()?.id === user.id;
      accountChanged = false;
      if (user) localStorage.setItem(BOUND, JSON.stringify({ server: api.getServer(), user }));
      else localStorage.removeItem(BOUND);
      const localUser = user ? rememberProfile(user) : get().localUser;
      if (user && sameAccount) {
        const changed = !sameProfile(get().currentUser, user);
        set((state) => ({
          currentUser: user, localUser,
          events: changed ? withMyProfile(state.events, user.id, user.display_name, user.color) : state.events,
        }));
        if (changed) void refreshWorkspace(true);
        return;
      }
      generation++;
      confirmAccount = false;
      if (syncInFlight && user) dirty = true;
      disconnectWS();
      const selfId = user?.id || get().localUser.id;
      set({
        currentUser: user, selfId, localUser, syncEnabled: !!user, sessionChanged: false,
        events: [], pendingCount: 0, conflicts: [], version: 0, lastSyncAt: null, syncError: null,
        syncStatus: user ? "syncing" : "local",
      });
      void refreshWorkspace(true);
    },
    setLocalPrefs: (partial) => {
      const { currentUser, localUser: previous, selfId, events } = get();
      const localUser = savePrefs(currentUser
        ? { ...partial, color: currentUser.color, display_name: displayNameFor(currentUser), display_name_source: "account" }
        : partial);
      const changed = !currentUser && previous.display_name !== localUser.display_name;
      set({ localUser, events: changed ? withMyProfile(events, selfId, localUser.display_name) : events });
      if (changed) void refreshWorkspace(true);
    },
    setSyncEnabled: (b) => set({ syncEnabled: b, syncStatus: b ? "syncing" : "local" }),
    setSyncStatus: (status) => set({ syncStatus: status }),
    setConnectionState: (connectionState) => set({ connectionState }),
    setVersion: (version) => set({ version }),
    setPendingCount: (pendingCount) => set({ pendingCount }),

    importLocalEvents: async () => {
      const ctx = guard();
      if (!ctx.state.currentUser || !ctx.state.syncEnabled || ctx.scope === LOCAL_SCOPE) {
        throw new Error("请先登录云账号");
      }
      let count = 0;
      await changeOutbox(ctx.scope, (draft, source) => {
        ctx.check();
        const user = get().currentUser!;
        count = 0;
        const occupied = new Set([...draft.pending.map(p => p.data.id), ...draft.conflicts.map(c => c.id)]);
        for (const [id, local] of source!) {
          if (local.deleted || local.owner_id !== LOCAL_SCOPE || occupied.has(id) || draft.events.has(id)) continue;
          validRange(local);
          const event = { ...local, owner_id: user.id, owner_display_name: user.display_name,
            owner_color: user.color, version: 1 };
          draft.events.set(id, event);
          draft.pending.push(queued("create", { id, ...eventFields(event) }));
          source!.delete(id);
          count++;
        }
      }, publish, ctx.active);
      if (count && ctx.active()) dirty = true;
      return count;
    },
    localCreate: (data) => localChange("create", crypto.randomUUID(), data),
    localUpdate: (id, data, expected) => localChange("update", id, data, expected),
    localDelete: (id, expected) => localChange("delete", id, {}, expected),
    localRestore: (id, data) => {
      const ctx = guard();
      return changeOutbox(ctx.scope, (draft) => {
        ctx.check();
        if (draft.pending.some((entry) => entry.data.id === id)) throw new Error("请先处理该日程的待上传修改");
        const existing = draft.events.get(id);
        const now = new Date().toISOString();
        const restored = {
          owner_id: ctx.state.selfId, visibility: "busy", all_day: false,
          created_at: now, updated_at: now, version: 1,
          ...existing, ...data, id,
        } as EventItem;
        validRange(restored);
        if (restored.owner_id === ctx.state.selfId) restored.owner_display_name = myName(get());
        draft.events.set(id, restored);
      }, publish);
    },

    syncNow: () => runSync(),
    doPull: () => {
      dirty = true;
      return runSync();
    },
    // 入队已和日程同事务提交。这里仅负责唤醒执行者。
    pushLocalChange: () => {
      dirty = true;
      void get().syncNow();
    },

    resolveConflict: async (action, expected = get().conflicts[0]) => {
      if (!expected) return;
      const ctx = guard();
      if (!ctx.state.syncEnabled) throw new Error("请先连接同步服务器");
      if (action === "server" && !hasRemote(expected)) {
        // 早期版本的冲突表只有版本号，增量游标可能已跨过该事件。
        const remote = (await api.sync.pull(0)).events.find((row) => row.id === expected.id);
        if (!remote || remote.version < expected.server_version) throw new Error("无法取得服务器日程，请重试");
        await changeOutbox(ctx.scope, (draft) => {
          ctx.check();
          draft.conflicts = draft.conflicts.map((c) => c.id === remote.id && remote.version >= c.server_version
            ? { ...c, server_version: remote.version, serverSnapshot: remote } : c);
        }, publish);
        throw new Error("已载入服务器内容，请核对后再次选择");
      }
      await changeOutbox(ctx.scope, (draft) => {
        ctx.check();
        chooseVersion(draft, expected, action);
      }, publish);
      if (!ctx.active()) return;
      dirty = true;
      await get().syncNow();
      if (get().conflicts.some((c) => c.id === expected.id)) {
        throw new Error(get().syncError || "服务器上的日程又有变更，请重新核对");
      }
    },
    disconnect: async () => {
      generation++;
      disconnectWS();
      set({syncEnabled:false});
      await api.clearToken();
      get().setUser(null);
    },
  };
});

let confirmAccount = false;

async function runSync(): Promise<void> {
  if (!useEventStore.getState().syncEnabled) return;
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    do {
      dirty = false;
      let ctx = guard();
      if (!ctx.state.syncEnabled || !ctx.active()) return;
      useEventStore.setState({ syncStatus: "syncing" });
      try {
        if (confirmAccount || !ctx.state.currentUser) {
          const user = await api.auth.me();
          if (!ctx.active() || !useEventStore.getState().syncEnabled) return;
          if (!ctx.state.currentUser || sameProfile(ctx.state.currentUser, boundUser())) {
            ctx.state.setUser(user);
          }
          confirmAccount = false;
          ctx = guard();
        }
        // WebView2 两窗共享同源 Web Lock。没有 Web Locks 的浏览器仍靠事务
        // 修订号与 opId 防止误删队列项，服务器可能收到重复请求。
        const run = () => syncWorkspace(ctx);
        if (navigator.locks?.request) await navigator.locks.request("mincal-sync:" + ctx.scope, run);
        else await run();
        if (ctx.active() && (!ws || ws.readyState > 1)) connectWS();
      } catch (error) {
        if (ctx.active()) useEventStore.setState({
          syncStatus: "error",
          syncError: "同步失败，修改已保存在本机。" + errorMessage(error),
        });
      }
    } while (dirty && useEventStore.getState().syncEnabled);
  })();
  try {
    await syncInFlight;
  } finally {
    syncInFlight = null;
    // 任务完成与清空引用之间仍可能有一次本地提交。
    if (dirty && useEventStore.getState().syncEnabled) void runSync();
  }
}

async function syncWorkspace(ctx: ReturnType<typeof guard>) {
  const active = () => ctx.active() && useEventStore.getState().syncEnabled;
  const { scope } = ctx;
  if (!active()) return;
  const blocked = new Set<string>();
  let warning: string | null = null;
  let workspace = await readOutbox(scope);
  if (!active()) return;
  publish(workspace);
  while (active()) {
    const conflicts = new Map(workspace.conflicts.map((row) => [row.id, row]));
    const change = workspace.pending.find((entry) => {
      const conflict = conflicts.get(entry.data.id);
      return !blocked.has(entry.data.id) && (!conflict || conflict.retryOpId === entry.opId);
    });
    if (!change) break;
    const id = change.data.id;
    const result = (await api.sync.push([{ op: change.op, data: change.data }])).results?.[0];
    if (!active()) return;
    const allowed = change.op === "create" ? ["created", "already_exists"]
      : change.op === "delete" ? ["deleted", "already_deleted", "not_found"] : ["updated", "not_found"];
    if (!result || result.id !== id || !(allowed.includes(result.status) || result.status === "conflict")) {
      blocked.add(id);
      warning = "有日程未上传，请核对后重试。" + (result?.status || "无有效回执");
      continue;
    }
    try {
      await changeOutbox(scope, (draft) => {
        ctx.check();
        acknowledge(draft, change, result);
      }, (next) => {
        workspace = next;
        if (active()) publish(next);
      });
    } catch (error) {
      if (active()) storageError(error);
      return;
    }
  }
  if (!active()) return;
  const profileAtRequest = boundUser();
  const result = await api.sync.pull(workspace.version);
  if (!active()) return;
  if (result.current_user && result.current_user.id !== ctx.state.selfId) {
    throw new Error("同步账号不匹配，请重新登录");
  }
  // 在拉取期间若本机另一窗口已改名，旧响应不能把刚保存的资料回滚。
  if (result.current_user && sameProfile(profileAtRequest, boundUser())) {
    ctx.state.setUser(result.current_user);
  }
  try {
    await changeOutbox(scope, (draft) => {
      ctx.check();
      applyPull(draft, { ...result, current_user: boundUser() ?? undefined }, ctx.state.selfId);
    }, (next) => {
      if (!active()) return;
      publish(next);
      useEventStore.setState({
        syncStatus: next.conflicts.length ? "conflict" :
          next.pending.length ? dirty ? "syncing" : "error" : "synced",
        syncError: next.pending.length ? warning : null,
        lastSyncAt: Date.now(),
      });
    });
  } catch (error) {
    if (active()) storageError(error);
  }
}

export function setupFocusSync(): void {
  lastFocusPullAt = null;
  if (focusSyncAttached) return;
  focusSyncAttached = true;
  window.addEventListener("storage", (event) => {
    const store = useEventStore.getState();
    if (event.key === PREFS_KEY && !store.currentUser && !accountChanged) {
      const localUser = getPrefs();
      useEventStore.setState({
        localUser, events: withMyProfile(store.events, store.selfId, localUser.display_name),
      });
      return;
    }
    if (event.key === BOUND && event.newValue !== event.oldValue) {
      const user = boundUser(event.newValue);
      if (!accountChanged && user && user.id === store.currentUser?.id &&
          boundUser(event.oldValue)?.id === user.id) {
        if (event.newValue !== localStorage.getItem(BOUND)) return;
        useEventStore.setState({
          currentUser: user, localUser: rememberProfile(user),
          events: withMyProfile(store.events, user.id, user.display_name, user.color),
        });
        return;
      }
      accountChanged = true;
      generation++;
      disconnectWS();
      useEventStore.setState({
        syncEnabled: false, syncStatus: "error", sessionChanged: true,
        syncError: "另一窗口已切换账号，请在保留草稿后重新加载。",
      });
      return;
    }
    if (event.key === WORKSPACE_CHANGE && event.newValue) {
      try {
        const { scope } = JSON.parse(event.newValue);
        if (scope === scopeOf(useEventStore.getState())) void refreshWorkspace();
      } catch { /* 忽略格式错误的通知 */ }
    }
  });
  window.addEventListener("online", () => void useEventStore.getState().syncNow());
  attachFocusSync(() => {
    const now = Date.now();
    if (!shouldTriggerSync(lastFocusPullAt, now)) return;
    lastFocusPullAt = now;
    void refreshWorkspace();
    const store = useEventStore.getState();
    if (store.syncEnabled) void store.syncNow();
  });
}

function stopHeartbeat() {
  if (heartbeat !== null) clearInterval(heartbeat);
  heartbeat = null;
}

function connectWS() {
  const token = api.getToken();
  if (!token || !useEventStore.getState().syncEnabled) return;
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  wsReconnectTimer = null;
  const url = api.getServer().replace(/^http/, "ws") + `/sync/ws?token=${token}&${syncIdentityQuery()}`;
  try {
    useEventStore.getState().setConnectionState("connecting");
    const socket = new WebSocket(url);
    ws = socket;
    socket.onopen = () => {
      if (ws !== socket) return;
      reconnectAttempt = 0;
      useEventStore.getState().setConnectionState("online");
      stopHeartbeat();
      heartbeat = setInterval(() => {
        if (socket.readyState === 1) socket.send("ping");
      }, 30_000);
      void useEventStore.getState().syncNow();
    };
    socket.onmessage = (msg) => {
      if (ws !== socket || msg.data === "pong") return;
      try {
        const data = JSON.parse(msg.data);
        if (["event_updated", "event_created", "event_deleted", "sync_required"].includes(data.type)) {
          void useEventStore.getState().doPull();
        }
      } catch { /* 忽略无法识别的消息 */ }
    };
    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      stopHeartbeat();
      if (useEventStore.getState().syncEnabled) {
        useEventStore.setState({ syncStatus: "offline" });
        scheduleReconnect();
      }
    };
    socket.onerror = () => socket.close();
  } catch {
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (wsReconnectTimer) return;
  useEventStore.getState().setConnectionState("reconnecting");
  const delay = backoffDelay(reconnectAttempt++);
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    connectWS();
  }, delay);
}

export function disconnectWS() {
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  wsReconnectTimer = null;
  reconnectAttempt = 0;
  stopHeartbeat();
  if (ws) ws.onclose = null;
  ws?.close();
  ws = null;
  useEventStore.getState().setConnectionState("offline");
}
