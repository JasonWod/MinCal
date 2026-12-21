// Local-first persistence layer backed by IndexedDB.
// This is the source of truth for the app: events live here and work fully
// offline. Server sync (lib/api.ts) is an optional mirror on top of this.
//
// No external dependencies — raw IndexedDB wrapped in Promises, so the
// Windows cross-compile picks up zero new packages.
//
// v0.2.0：title/location/description 三个敏感字段落盘前用 AES-GCM 加密
// （lib/crypto.ts），读取时解密；索引字段（start_time/owner_id）保持明文。
// 旧明文数据下次写回时自动迁移为密文。

import type { EventItem } from "./types";
import { encryptField, decryptField } from "./crypto";

const DB_NAME = "mincal";
const DB_VERSION = 2;
const STORE = "events";
const ACCOUNT_EVENTS = "accountEvents";
const SYNC_STATE = "syncState";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "id" });
        store.createIndex("start_time", "start_time");
        store.createIndex("owner_id", "owner_id");
      }
      // v1 的原始数据仍留在 events。账号数据用复合主键，避免不同服务器
      // 使用相同事件 UUID 时相互覆盖。
      if (!db.objectStoreNames.contains(ACCOUNT_EVENTS)) {
        db.createObjectStore(ACCOUNT_EVENTS, { keyPath: ["scope", "id"] })
          .createIndex("scope", "scope");
      }
      if (!db.objectStoreNames.contains(SYNC_STATE)) {
        db.createObjectStore(SYNC_STATE, { keyPath: "scope" });
      }
    };
    req.onsuccess = () => {
      req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error || new Error("Failed to open IndexedDB"));
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

function tx(db: IDBDatabase, mode: IDBTransactionMode) {
  return db.transaction(STORE, mode).objectStore(STORE);
}

const SENSITIVE_FIELDS = ["title", "location", "description"] as const;

/** 落盘前加密敏感字段；已是密文的字段跳过（幂等）。 */
async function sealEvent(event: EventItem): Promise<EventItem> {
  const sealed: EventItem = { ...event };
  for (const field of SENSITIVE_FIELDS) {
    const value = sealed[field];
    if (typeof value === "string" && value && !value.startsWith("v1:")) {
      sealed[field] = await encryptField(value);
    }
  }
  return sealed;
}

/** 读取后解密敏感字段；明文（旧数据）原样返回。 */
async function unsealEvent(event: EventItem): Promise<EventItem> {
  const open: EventItem = { ...event };
  for (const field of SENSITIVE_FIELDS) {
    const value = open[field];
    if (typeof value === "string" && value.startsWith("v1:")) {
      open[field] = await decryptField(value);
    }
  }
  return open;
}

/** Read every locally stored event. */
export async function getAllLocalEvents(): Promise<EventItem[]> {
  const db = await openDB();
  const raw = await new Promise<EventItem[]>((resolve, reject) => {
    const req = tx(db, "readonly").getAll();
    req.onsuccess = () => resolve((req.result as EventItem[]) || []);
    req.onerror = () => reject(req.error || new Error("Failed to read events"));
  });
  return Promise.all(raw.map(unsealEvent));
}

/** Insert or replace a single event (keyed by id). */
export async function putLocalEvent(event: EventItem): Promise<void> {
  const sealed = await sealEvent(event);
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, "readwrite");
    t.objectStore(STORE).put(sealed);
    t.oncomplete = () => resolve();
    t.onabort = () => reject(t.error || new Error("Storage transaction aborted"));
    t.onerror = () => reject(t.error || new Error("Failed to write event"));
  });
}

/** Bulk insert/replace — used when importing a full server snapshot locally. */
export async function putAllLocalEvents(events: EventItem[]): Promise<void> {
  if (events.length === 0) return;
  const sealed = await Promise.all(events.map(sealEvent));
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, "readwrite");
    const store = t.objectStore(STORE);
    for (const e of sealed) store.put(e);
    t.oncomplete = () => resolve();
    t.onabort = () => reject(t.error || new Error("Storage transaction aborted"));
    t.onerror = () => reject(t.error || new Error("Failed to bulk-write events"));
  });
}

/** Delete a single event by id (no-op if absent). */
export async function deleteLocalEvent(id: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, "readwrite");
    t.objectStore(STORE).delete(id);
    t.oncomplete = () => resolve();
    t.onabort = () => reject(t.error || new Error("Storage transaction aborted"));
    t.onerror = () => reject(t.error || new Error("Failed to delete event"));
  });
}

/** Wipe all local events (e.g. "clear offline data"). */
export async function clearLocalEvents(): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const stores = [STORE, ACCOUNT_EVENTS, SYNC_STATE];
    const t = db.transaction(stores, "readwrite");
    for (const name of stores) t.objectStore(name).clear();
    t.oncomplete = () => resolve();
    t.onabort = () => reject(t.error || new Error("Storage transaction aborted"));
    t.onerror = () => reject(t.error || new Error("Failed to clear events"));
  });
}

interface SyncRow {
  scope: string;
  revision: number;
  body: string;
}

export const LOCAL_SCOPE = "local";

/** 只在本地修订变化时读取事件。事件与队列在同一只读事务内取得。 */
export async function readWorkspace(scope: string, knownRevision?: number) {
  const db = await openDB();
  const local = scope === LOCAL_SCOPE;
  const storeName = local ? STORE : ACCOUNT_EVENTS;
  const snapshot = await new Promise<{ row?: SyncRow; events: EventItem[] } | null>((resolve, reject) => {
    const t = db.transaction([storeName, SYNC_STATE], "readonly");
    const state = t.objectStore(SYNC_STATE).get(scope);
    t.onabort = () => reject(t.error || new Error("读取本地工作区失败"));
    state.onsuccess = () => {
      const row: SyncRow | undefined = state.result;
      if (row && knownRevision === row.revision) return resolve(null);
      const store = t.objectStore(storeName);
      const req = local ? store.getAll() : store.index("scope").getAll(scope);
      req.onsuccess = () => {
        const events = req.result.map(({ scope: _scope, ...event }) => event as EventItem);
        resolve({ row, events: local ? events.filter((e) => e.owner_id === "local" || !e.owner_id || e.owner_id === "unknown") : events });
      };
    };
  });
  if (!snapshot) return null;
  const { row, events } = snapshot;
  return {
    revision: row?.revision ?? 0,
    body: row ? await decryptField(row.body) : undefined,
    events: await Promise.all(events.map(unsealEvent)),
  };
}

/**
 * 先完成异步编码，再开启事务。比较修订号后一次提交增量、队列、冲突及游标。
 * 如果另一窗口抢先提交，调用者必须重读并重新应用本次操作。
 */
export async function commitWorkspace(
  scope: string, revision: number, state: string,
  updates: EventItem[], removals: string[],
  transfer?: { revision: number; ids: string[]; active: () => boolean }
): Promise<boolean> {
  const db = await openDB();
  const [body, rows] = await Promise.all([encryptField(state), Promise.all(updates.map(sealEvent))]);
  const local = scope === LOCAL_SCOPE;
  const storeName = local ? STORE : ACCOUNT_EVENTS;
  return new Promise((resolve, reject) => {
    const t = db.transaction(transfer ? [ACCOUNT_EVENTS, STORE, SYNC_STATE] : [storeName, SYNC_STATE], "readwrite");
    const states = t.objectStore(SYNC_STATE);
    const events = t.objectStore(storeName);
    const source = transfer && states.get(LOCAL_SCOPE);
    const read = states.get(scope);
    let applied = false;
    t.oncomplete = () => resolve(applied);
    t.onabort = () => reject(t.error || new Error("本地存储事务中断"));
    read.onsuccess = () => {
      if ((read.result?.revision ?? 0) !== revision) return;
      // 两个工作区一起提交。任一窗口有新编辑时，重新读取后再迁入。
      if (transfer && source) {
        const row: SyncRow | undefined = source.result;
        if (local || row?.revision !== transfer.revision || !transfer.active()) return;
        for (const id of transfer.ids) t.objectStore(STORE).delete(id);
        states.put({ ...row, revision: row.revision + 1 });
      }
      for (const row of rows) events.put(local ? row : { ...row, scope });
      for (const id of removals) events.delete(local ? id : [scope, id]);
      states.put({ scope, revision: revision + 1, body });
      applied = true;
    };
  });
}
