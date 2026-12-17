import { isOwnerOf } from "../lib/eventUtils";
import { create } from "zustand";
import type { EventItem, User, SyncStatus } from "../lib/types";
import type { LocalPrefs } from "../lib/prefs";
import { getPrefs, savePrefs } from "../lib/prefs";
import {
  getAllLocalEvents,
  putLocalEvent,
  putAllLocalEvents,
  deleteLocalEvent,
} from "../lib/localStore";
import * as api from "../lib/api";
import { syncExecutor } from "../sync/syncExecutor";
import * as outbox from "../sync/outbox";
import { syncIdentityQuery } from "../lib/workspace";
import {
  backoffDelay,
  shouldTriggerSync,
  attachFocusSync,
  type ConnectionState,
} from "../sync/reconnect";

// Local-first event store.
//
// Invariants:
//  - `events` is always populated from local storage (IndexedDB) first, so the
//    UI works with no network and no account.
//  - Local mutations commit to IndexedDB before becoming visible in memory.
//  - Network sync (push/pull/websocket) is only attempted when `syncEnabled`
//    is true (a server is configured and the user has a valid token), and any
//    network failure degrades gracefully to "offline" without touching local
//    data.

export interface SyncConflict {
  id: string;
  server_version: number;
}

interface EventStore {
  // State
  events: EventItem[];
  localUser: LocalPrefs;
  selfId: string; // currentUser?.id || localUser.id
  currentUser: User | null; // optional server identity
  syncEnabled: boolean;
  syncStatus: SyncStatus;
  /** WebSocket 连接状态（US-010），供托盘显示。 */
  connectionState: ConnectionState;
  pendingCount: number;
  syncError: string | null;
  conflicts: SyncConflict[];
  /** outbox 超上限被丢弃的累计条数（US-009，供 UI 提示用户） */
  droppedCount: number;
  lastSyncAt: number | null;
  version: number;
  initialized: boolean;

  // Actions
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

  // Local (always available)
  localCreate: (data: Record<string, unknown>) => Promise<void>;
  localUpdate: (id: string, data: Record<string, unknown>) => Promise<void>;
  localDelete: (id: string) => Promise<void>;
  /** 服务器确认后的回写：把已确认的事件版本写回本地（同样经执行器串行化） */
  localRestore: (id: string, data: Record<string, unknown>) => Promise<void>;

  // Sync (optional, only when connected)
  syncNow: () => Promise<void>;
  doPull: () => Promise<void>;
  pushLocalChange: (op: "create" | "update" | "delete", data: Record<string, unknown>) => void;
  resolveConflict: (action: "mine" | "server") => Promise<void>;
  disconnect: () => void;
}

let ws: WebSocket | null = null;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let initStarted = false;
let syncInFlight: Promise<void> | null = null;
let focusSyncAttached = false;
let lastFocusPullAt: number | null = null;

function recomputeSelfId(currentUser: User | null, localUser: LocalPrefs): string {
  return currentUser?.id || localUser.id;
}

export const useEventStore = create<EventStore>((set, get) => {
  const initialPrefs = getPrefs();

  return {
    events: [],
    localUser: initialPrefs,
    selfId: recomputeSelfId(null, initialPrefs),
    currentUser: null,
    syncEnabled: false,
    syncStatus: "local",
    connectionState: "offline",
    pendingCount: 0,
    syncError: null,
    conflicts: [],
    droppedCount: outbox.getDroppedCount(),
    lastSyncAt: null,
    version: 0,
    initialized: false,

    init: async () => {
      if (initStarted) return;
      initStarted = true;
      try {
        // 1) Load local data first — this is what makes the app usable offline.
        const local = await getAllLocalEvents();
        set({ events: local });
      } catch (e) {
        console.warn("local store load failed, starting empty", e);
        set({ events: [] });
      }
      // 恢复持久 outbox 状态（US-009）：重启后被丢弃的计数仍然可见。
      set({ droppedCount: outbox.getDroppedCount() });
      // US-010：页面变可见 / 窗口重新聚焦时触发一次同步拉取（5s 去重）。
      setupFocusSync();
      set({ initialized: true });
      // 2) If a server is already configured and we hold a token, go online.
      const token = api.getToken();
      const server = api.getServer();
      if (token && server && server.trim()) {
        get().setSyncEnabled(true);
        void get().syncNow();
      } else {
        set({ syncStatus: "local" });
      }
    },

    setEvents: (events) => set({ events }),
    addEvent: (event) => set((s) => ({ events: [...s.events, event] })),
    updateEvent: (event) =>
      set((s) => ({ events: s.events.map((e) => (e.id === event.id ? event : e)) })),
    deleteEvent: (id) =>
      set((s) => ({ events: s.events.filter((e) => e.id !== id) })),
    setUser: (user) =>
      set((s) => ({
        currentUser: user,
        selfId: recomputeSelfId(user, s.localUser),
        syncEnabled: !!user,
        version: s.currentUser?.id === user?.id ? s.version : 0,
      })),
    setLocalPrefs: (partial) => {
      const next = savePrefs(partial);
      set((s) => ({ localUser: next, selfId: recomputeSelfId(s.currentUser, next) }));
    },
    setSyncEnabled: (b) => set({ syncEnabled: b, syncStatus: b ? "syncing" : "local" }),
    setSyncStatus: (status) => set({ syncStatus: status }),
    setConnectionState: (state) => set({ connectionState: state }),
    setVersion: (v) => set({ version: v }),
    setPendingCount: (n) => set({ pendingCount: n }),

    // 本地变更的同步副作用统一经 syncExecutor 串行执行，
    // 保证同一事件的连续修改按入队顺序生效、不互相覆盖。
    localCreate: (data) =>
      syncExecutor.enqueue(async () => {
        const { selfId, currentUser, localUser } = get();
        const now = new Date().toISOString();
        const event: EventItem = {
          id: crypto.randomUUID(),
          owner_id: selfId,
          owner_display_name: currentUser?.display_name || localUser.display_name,
          title: (data.title as string) || "新事件",
          description: data.description as string | undefined,
          start_time: data.start_time as string,
          end_time: data.end_time as string,
          location: data.location as string | undefined,
          color: data.color as string | undefined,
          visibility: (data.visibility as EventItem["visibility"]) || "busy",
          all_day: (data.all_day as boolean) || false,
          created_at: now,
          updated_at: now,
          version: 1,
        };
        await putLocalEvent(event);
        get().addEvent(event);
        // US-009：持久 outbox 入队（离线也记录，重启后可恢复未同步操作）。
        outbox.appendOutbox("create", { ...data, id: event.id });
        set({ droppedCount: outbox.getDroppedCount() });
        if (get().syncEnabled) get().pushLocalChange("create", { ...data, id: event.id });
      }),

    localUpdate: (id, data) =>
      syncExecutor.enqueue(async () => {
        const existing = get().events.find((e) => e.id === id);
        if (!existing) return;
        if (!isOwnerOf(existing, get().selfId)) throw new Error("仅创建者可以修改日程");
        const updated: EventItem = {
          ...existing,
          ...(data as Partial<EventItem>),
          updated_at: new Date().toISOString(),
          version: existing.version + 1,
        };
        await putLocalEvent(updated);
        get().updateEvent(updated);
        outbox.appendOutbox("update", { ...data, id, version: existing.version });
        set({ droppedCount: outbox.getDroppedCount() });
        if (get().syncEnabled) get().pushLocalChange("update", { ...data, id, version: existing.version });
      }),

    localDelete: (id) =>
      syncExecutor.enqueue(async () => {
        const existing = get().events.find((e) => e.id === id);
        if (!existing) return;
        if (!isOwnerOf(existing, get().selfId)) throw new Error("仅创建者可以删除日程");
        await deleteLocalEvent(id);
        get().deleteEvent(id);
        // US-009：本地删除产生 tombstone（{op:'delete', deleted:true}），
        // 重连推送后若服务器仍持有该事件，经 localRestore 以服务器为准恢复。
        outbox.appendOutbox("delete", { id });
        set({ droppedCount: outbox.getDroppedCount() });
        if (get().syncEnabled) get().pushLocalChange("delete", { id });
      }),

    localRestore: (id, data) =>
      syncExecutor.enqueue(async () => {
        // 服务器已接管该事件：清除本地删除 tombstone（US-009）。
        outbox.clearTombstone(id);
        const now = new Date().toISOString();
        const existing = get().events.find((e) => e.id === id);
        if (!existing) {
          // tombstone 恢复场景：本地已删但服务器仍有该事件，按服务器数据重建。
          const restored: EventItem = {
            id,
            owner_id: (data.owner_id as string) || get().selfId,
            owner_display_name: data.owner_display_name as string | undefined,
            title: (data.title as string) || "新事件",
            description: data.description as string | undefined,
            start_time: data.start_time as string,
            end_time: data.end_time as string,
            location: data.location as string | undefined,
            color: data.color as string | undefined,
            visibility: (data.visibility as EventItem["visibility"]) || "busy",
            all_day: (data.all_day as boolean) || false,
            created_at: (data.created_at as string) || now,
            updated_at: now,
            version: (data.version as number) ?? 1,
          };
          await putLocalEvent(restored);
          get().addEvent(restored);
          return;
        }
        const restored: EventItem = {
          ...existing,
          ...(data as Partial<EventItem>),
          updated_at: now,
        };
        await putLocalEvent(restored);
        get().updateEvent(restored);
      }),

    syncNow: async () => {
      if (!get().syncEnabled) return;
      if (syncInFlight) return syncInFlight;
      const server = api.getServer();
      syncInFlight = (async () => {
        set({ syncStatus: "syncing" });
        try {
          if (!get().currentUser) get().setUser(await api.auth.me());
          if (!get().syncEnabled || api.getServer() !== server) return;
          await flushPending();
          if (!get().syncEnabled || api.getServer() !== server) return;
          await get().doPull();
          if (!ws || ws.readyState > 1) connectWS();
        } catch (error) {
          if (get().syncEnabled && api.getServer() === server) set({
            syncStatus: "error",
            syncError: `同步失败，修改已保存在本机。${error instanceof Error ? error.message : "请检查网络后重试"}`,
          });
        }
      })();
      try { await syncInFlight; } finally { syncInFlight = null; }
    },

    doPull: async () => {
      if (!get().syncEnabled) return;
      try {
        const { version, selfId } = get();
        const server = api.getServer();
        const result = await api.sync.pull(version);
        if (!get().syncEnabled || get().selfId !== selfId || api.getServer() !== server) return;
        // Merge remote into local: keep local as source of truth, fold in new
        // / newer remote rows, never drop locally-authored events.
        const map = new Map<string, EventItem>(get().events.map((e) => [e.id, e]));
        for (const r of result.events) {
          if (pendingChanges().some((c) => c.data.id === r.id)) continue;
          if (r.deleted) { map.delete(r.id); continue; }
          const existing = map.get(r.id);
          if (!existing) {
            map.set(r.id, r);
          } else {
            const rNewer =
              r.version > existing.version ||
              (r.version === existing.version && (r.updated_at || "") > (existing.updated_at || ""));
            if (
              rNewer ||
              (!existing.owner_display_name && r.owner_display_name)
            ) {
              map.set(r.id, r);
            }
          }
        }
        // Only surface others' events if they are not private.
        const visible = Array.from(map.values()).filter(
          (e) => e.owner_id === selfId || e.visibility !== "private"
        );
        const pending = pendingChanges();
        const conflicts = get().conflicts;
        set({
          events: visible,
          version: result.version,
          syncStatus: conflicts.length ? "conflict" : pending.length ? "error" : "synced",
          pendingCount: pending.length,
          syncError: pending.length && !conflicts.length ? "仍有修改待上传，请重试同步" : null,
          lastSyncAt: Date.now(),
        });
        await putAllLocalEvents(visible);
        for (const r of result.events) {
          if (r.deleted && !pendingChanges().some((c) => c.data.id === r.id)) await deleteLocalEvent(r.id);
        }
      } catch {
        set({ syncStatus: "offline", syncError: "同步失败，修改已保存在本机。请检查网络或重新登录后重试。" });
      }
    },

    pushLocalChange: (op, data) => {
      if (!get().syncEnabled) return;
      try {
        const changes = pendingChanges();
        changes.push({ op, data });
        savePending(changes);
        set({ pendingCount: changes.length, syncStatus: "syncing", syncError: null });
        void get().syncNow();
      } catch {
        set({ syncStatus: "error", syncError: "日程已保存到本机，但无法保存上传队列，请勿关闭应用并检查存储空间。" });
      }
    },

    resolveConflict: async (action) => {
      const conflict = get().conflicts[0];
      if (!conflict) return;
      let changes = pendingChanges();
      if (action === "server") {
        // 采用服务器版本：丢弃该事件的本地待上传修改，拉取最新数据。
        changes = changes.filter((c) => c.data.id !== conflict.id);
        savePending(changes);
        set({
          conflicts: get().conflicts.filter((c) => c.id !== conflict.id),
          pendingCount: changes.length,
          syncError: null,
        });
        await get().doPull();
        return;
      }
      // 保留我的：先拉取最新 version 作为基准，再重推本地内容。
      await get().doPull();
      changes = pendingChanges();
      for (const c of changes) {
        if (c.data.id === conflict.id && c.op === "update") c.data.version = get().version;
      }
      savePending(changes);
      set({ conflicts: get().conflicts.filter((c) => c.id !== conflict.id) });
      await get().syncNow();
    },

    disconnect: () => {
      api.clearToken();
      if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
      reconnectAttempt = 0;
      if (ws) ws.onclose = null;
      ws?.close();
      ws = null;
      set({ currentUser: null, syncEnabled: false, syncStatus: "local", connectionState: "offline", pendingCount: 0, syncError: null, conflicts: [] });
      set((s) => ({ selfId: recomputeSelfId(null, s.localUser) }));
    },
  };
});

// Internal helper not part of the public action surface above.
// (init() sets the `initialized` flag directly via set(); nothing to attach.)

// US-010：焦点/可见性触发的拉取，距上次不足 5s 直接跳过；
// 实际拉取经 syncExecutor 入队，与手动 syncNow 共用串行队列，不产生并发推送。
export function setupFocusSync(): void {
  lastFocusPullAt = null;
  if (focusSyncAttached) return;
  focusSyncAttached = true;
  attachFocusSync(() => {
    const now = Date.now();
    if (!shouldTriggerSync(lastFocusPullAt, now)) return;
    lastFocusPullAt = now;
    const store = useEventStore.getState();
    if (!store.syncEnabled) return;
    syncExecutor.enqueue(() => store.syncNow()).catch(() => undefined);
  });
}

// WebSocket connection (optional, only meaningful when syncEnabled).
function connectWS() {
  const token = api.getToken();
  if (!token || !useEventStore.getState().syncEnabled) return;
  // US-007：连接请求附带工作区身份（workspaceId + deviceLabel）。
  const url = api.getServer().replace(/^http/, "ws") + `/sync/ws?token=${token}&${syncIdentityQuery()}`;

  try {
    useEventStore.getState().setConnectionState("connecting");
    ws = new WebSocket(url);
    ws.onopen = () => {
      // 连接成功：重置退避计数，并立即经执行器入队一次增量拉取（US-010）。
      reconnectAttempt = 0;
      useEventStore.getState().setConnectionState("online");
      syncExecutor.enqueue(() => useEventStore.getState().syncNow()).catch(() => undefined);
    };
    ws.onmessage = (msg) => {
      try {
        const data = JSON.parse(msg.data);
        if (
          data.type === "event_updated" ||
          data.type === "event_created" ||
          data.type === "event_deleted"
        ) {
          useEventStore.getState().doPull();
        }
      } catch {
        /* ignore malformed frames */
      }
    };
    ws.onclose = () => {
      if (useEventStore.getState().syncEnabled) {
        useEventStore.setState({ syncStatus: "offline" });
        scheduleReconnect();
      }
    };
    ws.onerror = () => ws?.close();
  } catch {
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (wsReconnectTimer) return;
  // US-010：指数退避（1s 起、×2、30s 封顶、±20% 抖动）。
  useEventStore.getState().setConnectionState("reconnecting");
  const delay = backoffDelay(reconnectAttempt);
  reconnectAttempt += 1;
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    connectWS();
  }, delay);
}

export function disconnectWS() {
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  wsReconnectTimer = null;
  reconnectAttempt = 0;
  if (ws) ws.onclose = null;
  ws?.close();
  ws = null;
  useEventStore.getState().setConnectionState("offline");
}


type PendingChange = { op: "create" | "update" | "delete"; data: Record<string, unknown> };
function pendingKey() {
  return `mincal_pending:${api.getServer()}:${useEventStore.getState().selfId}`;
}
function pendingChanges(): PendingChange[] {
  return JSON.parse(localStorage.getItem(pendingKey()) || "[]");
}
function savePending(changes: PendingChange[]) {
  localStorage.setItem(pendingKey(), JSON.stringify(changes));
}
let flushing: Promise<void> | null = null;
async function flushPending() {
  if (flushing) return flushing;
  const key = pendingKey();
  flushing = (async () => {
    let changes = pendingChanges();
    useEventStore.setState({ pendingCount: changes.length });
    while (changes.length && useEventStore.getState().syncEnabled && pendingKey() === key) {
      const change = changes[0];
      const response = await api.sync.push([change]);
      const result = response.results?.[0];
      const allowed = change.op === "create" ? ["created", "already_exists"]
        : change.op === "delete" ? ["deleted", "already_deleted", "not_found"] : ["updated"];
      if (result?.status === "conflict") {
        // 服务器版本更新：记录冲突，保留队列条目等待用户选择解决方式。
        const conflict: SyncConflict = {
          id: String(change.data.id),
          server_version: result.server_version ?? 0,
        };
        // US-009：冲突写入持久冲突表（本地快照 + 服务器版本 + 时间戳）。
        outbox.recordConflict({
          id: conflict.id,
          op: change.op,
          localSnapshot: change.data,
          serverSnapshot: { version: result.server_version },
          at: Date.now(),
        });
        const existing = useEventStore.getState().conflicts;
        useEventStore.setState({
          conflicts: [...existing.filter((c) => c.id !== conflict.id), conflict],
          syncStatus: "conflict",
          syncError: null,
        });
        // 停止本轮上传，但保留队列；用户解决冲突后由 resolveConflict 重推。
        savePending(changes);
        useEventStore.setState({ pendingCount: changes.length });
        return;
      }
      if (!result || !allowed.includes(result.status)) {
        throw new Error(`上传失败：${result?.status || "未知响应"}`);
      }
      if (pendingKey() !== key || !useEventStore.getState().syncEnabled) return;
      changes = pendingChanges();
      changes.shift();
      // Use the acknowledged version for later edits rather than the local counter.
      if (result.version) {
        for (const next of changes) {
          if (next.data.id === change.data.id && next.op === "update") next.data.version = result.version;
        }
        const current = useEventStore.getState().events.find((e) => e.id === change.data.id);
        if (current) {
          const acknowledged = { ...current, version: result.version };
          await putLocalEvent(acknowledged);
          useEventStore.getState().updateEvent(acknowledged);
        }
      }
      savePending(changes);
      useEventStore.setState({ pendingCount: changes.length });
      // US-009：推送成功后从持久 outbox 出队（失败保留，按现有重试策略处理）。
      outbox.removeOutboxEntry(String(change.data.id), change.op);
    }
  })();
  try { await flushing; } finally { flushing = null; }
}
