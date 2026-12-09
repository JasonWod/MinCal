// Local-first persistence layer backed by IndexedDB.
// This is the source of truth for the app: events live here and work fully
// offline. Server sync (lib/api.ts) is an optional mirror on top of this.
//
// No external dependencies — raw IndexedDB wrapped in Promises, so the
// Windows cross-compile picks up zero new packages.
//
// v0.2.0：title/location/description 三个敏感字段落盘前用 AES-GCM 加密
// （lib/crypto.ts），读取时解密；索引字段（start_time/owner_id）保持明文。
// 旧明文数据在首次读取时自动迁移为密文。

import type { EventItem } from "./types";
import { encryptField, decryptField } from "./crypto";

const DB_NAME = "mincal";
const DB_VERSION = 1;
const STORE = "events";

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
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Failed to open IndexedDB"));
  });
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

/** 读取后解密敏感字段；明文（旧数据）原样返回并触发迁移。 */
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
    const t = db.transaction(STORE, "readwrite");
    t.objectStore(STORE).clear();
    t.oncomplete = () => resolve();
    t.onabort = () => reject(t.error || new Error("Storage transaction aborted"));
    t.onerror = () => reject(t.error || new Error("Failed to clear events"));
  });
}
