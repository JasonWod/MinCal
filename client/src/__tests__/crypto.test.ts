import { describe, it, expect, beforeEach } from "vitest";
import { encryptField, decryptField, _resetCryptoKey } from "../lib/crypto";
import { getAllLocalEvents, putLocalEvent, putAllLocalEvents, clearLocalEvents } from "../lib/localStore";
import type { EventItem } from "../lib/types";

// Node 20+ 的 jsdom 环境自带 webcrypto（含 SubtleCrypto），
// 因此这里覆盖的是真实加密路径：写入密文、读取解密、跨用例隔离。

function makeEvent(overrides: Partial<EventItem> = {}): EventItem {
  return {
    id: "evt-1",
    owner_id: "local",
    title: "敏感标题",
    description: "敏感描述",
    location: "敏感地点",
    start_time: "2026-12-09T09:00:00",
    end_time: "2026-12-09T10:00:00",
    visibility: "private",
    all_day: false,
    created_at: "2026-12-09T08:00:00",
    updated_at: "2026-12-09T08:00:00",
    version: 1,
    ...overrides,
  };
}

beforeEach(async () => {
  _resetCryptoKey();
  localStorage.clear();
  await clearLocalEvents();
});

describe("crypto：AES-GCM 加解密", () => {
  it("encryptField 产出 v1: 前缀密文", async () => {
    const cipher = await encryptField("hello");
    expect(cipher).toMatch(/^v1:.+:.+/);
    expect(cipher).not.toBe("hello");
  });

  it("decryptField 还原原文", async () => {
    const cipher = await encryptField("敏感内容 🔒");
    expect(await decryptField(cipher)).toBe("敏感内容 🔒");
  });

  it("decryptField 对非密文原样返回（旧明文数据兼容）", async () => {
    expect(await decryptField("旧明文标题")).toBe("旧明文标题");
  });
});

describe("localStore：敏感字段加密存储", () => {
  it("落盘的是密文，读取时还原明文", async () => {
    await putLocalEvent(makeEvent());
    // 直接读原始记录验证落盘密文
    const raw = await new Promise<EventItem[]>((resolve, reject) => {
      const req = (globalThis as any).indexedDB.open("mincal", 1);
      req.onsuccess = () => {
        const db = req.result;
        const r = db.transaction("events", "readonly").objectStore("events").getAll();
        r.onsuccess = () => resolve(r.result as EventItem[]);
        r.onerror = () => reject(r.error);
      };
      req.onerror = () => reject(req.error);
    });
    expect(raw[0].title).toMatch(/^v1:/);
    expect(raw[0].location).toMatch(/^v1:/);
    // 索引字段保持明文
    expect(raw[0].start_time).toBe("2026-12-09T09:00:00");
    expect(raw[0].owner_id).toBe("local");

    const all = await getAllLocalEvents();
    expect(all[0].title).toBe("敏感标题");
    expect(all[0].location).toBe("敏感地点");
    expect(all[0].description).toBe("敏感描述");
  });

  it("重复写入同一事件不产生重复记录", async () => {
    await putLocalEvent(makeEvent({ id: "evt-dup", title: "第一次" }));
    await putLocalEvent(makeEvent({ id: "evt-dup", title: "第二次" }));
    const all = await getAllLocalEvents();
    expect(all).toHaveLength(1);
    expect(all[0].title).toBe("第二次");
  });

  it("putAllLocalEvents 批量写入后可全部读出", async () => {
    await putAllLocalEvents([
      makeEvent({ id: "a", title: "A" }),
      makeEvent({ id: "b", title: "B" }),
    ]);
    const all = await getAllLocalEvents();
    expect(all.map((e) => e.title).sort()).toEqual(["A", "B"]);
  });

  it("旧明文数据读取后原样返回，再次写入时自动加密", async () => {
    // 模拟旧版本：直接写明文记录
    await putLocalEvent(makeEvent({ id: "legacy", title: "旧明文" }));
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("mincal", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction("events", "readwrite");
      t.objectStore("events").put({ ...makeEvent({ id: "legacy", title: "旧明文" }), title: "旧明文" });
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
    // 读取：明文原样返回（unseal 对非 v1: 前缀不处理）
    const all = await getAllLocalEvents();
    expect(all.find((e) => e.id === "legacy")!.title).toBe("旧明文");
    // 再次写入：seal 后变密文
    await putLocalEvent({ ...makeEvent({ id: "legacy" }), title: "旧明文" });
    const raw = await new Promise<EventItem[]>((resolve, reject) => {
      const req = indexedDB.open("mincal", 1);
      req.onsuccess = () => {
        const r = req.result.transaction("events", "readonly").objectStore("events").getAll();
        r.onsuccess = () => resolve(r.result as EventItem[]);
        r.onerror = () => reject(r.error);
      };
      req.onerror = () => reject(req.error);
    });
    expect(raw.find((e) => e.id === "legacy")!.title).toMatch(/^v1:/);
  });
});