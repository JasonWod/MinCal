import { describe, it, expect, vi } from "vitest";
import { useEventStore } from "../stores/eventStore";
import * as db from "../lib/localStore";
import { accountScope, changeOutbox, queued, readOutbox, getDroppedCount } from "../sync/outbox";
import { acknowledge, applyPull, chooseVersion } from "../sync/changes";
import type { EventItem } from "../lib/types";

const server = "https://calendar.test";
const scope = accountScope(server, "u1");
const event: EventItem = {
  id: "e1", owner_id: "u1", title: "周会", visibility: "busy", version: 7, all_day: false,
  start_time: "2027-02-12T10:00:00Z", end_time: "2027-02-12T11:00:00Z",
  created_at: "2027-02-12T10:00:00Z", updated_at: "2027-02-12T10:00:00Z",
};
const ignore = () => {};
const first = queued("update", {id: event.id, title: event.title, version: 6});
const ack = {id: event.id, status: "updated", version: 51};

async function seed() {
  await changeOutbox(scope, d => {
    d.events.set(event.id, event);
    d.pending.push(first);
  }, ignore);
}

describe("工作区事务与升级", () => {
  it("本机日程保存与删除均不生成跨账号的待发记录", async () => {
    const store = useEventStore.getState();
    await store.localCreate({ ...event });
    const id = useEventStore.getState().events[0].id;
    await store.localUpdate(id, {title: "改名"});
    expect((await readOutbox(db.LOCAL_SCOPE)).events.get(id)?.title).toBe("改名");
    await store.localDelete(id);
    expect((await readOutbox(db.LOCAL_SCOPE)).events.size).toBe(0);
    expect((await readOutbox(db.LOCAL_SCOPE)).pending).toEqual([]);
    expect(localStorage.getItem("mincal_outbox")).toBeNull();
  });

  it("旧版按服务器与账号迁移一次，保留源数据，排除其他用户", async () => {
    const key = "mincal_pending:" + server + ":u1";
    const raw = JSON.stringify([{op: first.op, data: first.data}]);
    localStorage.setItem(key, raw);
    await db.putAllLocalEvents([event, {...event, id:"foreign", owner_id:"u2"}]);
    expect((await readOutbox(scope)).pending).toHaveLength(1);
    expect(Array.from((await readOutbox(scope)).events.keys())).toEqual(["e1"]);
    expect((await readOutbox(accountScope(server, "u2"))).pending).toEqual([]);
    expect((await readOutbox(accountScope(server + "/2", "u1"))).events.size).toBe(0);
    expect((await readOutbox(db.LOCAL_SCOPE)).events.size).toBe(0);
    await changeOutbox(scope, d => { d.pending = []; }, ignore);
    vi.resetModules();
    const fresh = await import("../sync/outbox");
    expect((await fresh.readOutbox(scope)).pending).toEqual([]);
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it("记录损坏时停止迁移，避免写入空队列覆盖", async () => {
    const key = "mincal_pending:" + server + ":u1";
    localStorage.setItem(key, "[{}]");
    await expect(readOutbox(scope)).rejects.toThrow("旧版");
    expect((await db.readWorkspace(scope))?.revision).toBe(0);
    expect(localStorage.getItem(key)).toBe("[{}]");
  });

  it("超过旧上限仍完整保留，重启能恢复删除操作与历史丢弃计数", async () => {
    localStorage.setItem("mincal_outbox", JSON.stringify({ dropped: 4 }));
    await changeOutbox(scope, d => {
      for (let i = 0; i <= 1000; i++) d.pending.push(queued("delete", { id: String(i), version: 3 }));
    }, ignore);
    vi.resetModules();
    const restored = await (await import("../sync/outbox")).readOutbox(scope);
    expect(restored.pending).toHaveLength(1001);
    expect(restored.pending[0]).toMatchObject({op: "delete", data:{id:"0", version:3}});
    expect(getDroppedCount()).toBe(4);
  });

  it("写入失败时既不发布新状态，也不推进游标或移除队列", async () => {
    await seed();
    const publish = vi.fn();
    const spy = vi.spyOn(db, "commitWorkspace").mockRejectedValueOnce(new Error("quota"));
    try {
      await expect(changeOutbox(scope, d => {
        acknowledge(d, first, ack);
        d.version = 55;
      }, publish)).rejects.toThrow("quota");
      expect(publish).not.toHaveBeenCalled();
      expect(await readOutbox(scope)).toMatchObject({ pending:[first], version:0 });
    } finally { spy.mockRestore(); }
  });

  it("过期窗口提交不会覆盖先写入的日程", async () => {
    const stale = await readOutbox(scope);
    await seed();
    expect(await db.commitWorkspace(scope, stale.revision, "{}", [], ["e1"])).toBe(false);
    expect((await readOutbox(scope)).events.get("e1")).toEqual(event);
  });

  it("旧回执只确认对应操作，重复回执不能删掉后续修改", async () => {
    await seed();
    await changeOutbox(scope, d => {
      d.pending.push(queued("update", {id:"e1", title:"新标题", version:7}));
      d.events.set("e1", {...event, title:"新标题"});
      acknowledge(d, first, ack);
      acknowledge(d, first, ack);
    }, ignore);
    const next = await readOutbox(scope);
    expect(next.pending).toHaveLength(1);
    expect(next.pending[0].data.version).toBe(51);
    expect(next.events.get("e1")?.title).toBe("新标题");
  });

  it("不匹配的回执保留待发项，正确回执才允许出队", async () => {
    await seed();
    await expect(changeOutbox(scope, d => acknowledge(d, first, {...ack,id:"bad"}), ignore)).rejects.toThrow();
    expect((await readOutbox(scope)).pending).toEqual([first]);
    await changeOutbox(scope, d => acknowledge(d, first, ack), ignore);
    expect((await readOutbox(scope)).pending).toEqual([]);
  });

  it("冲突双份内容与游标一起恢复，保留我的修改直到新回执落盘", async () => {
    await seed();
    const remote = {...event, title:"远端", version:43};
    await changeOutbox(scope, d => {
      acknowledge(d, first, {id:"e1",status:"conflict",server_version:43});
      applyPull(d, {events:[remote],version:50}, "u1");
    }, ignore);
    vi.resetModules();
    const restored = await (await import("../sync/outbox")).readOutbox(scope);
    const [conflict] = restored.conflicts;
    expect(conflict.localSnapshot).toEqual(event);
    expect(conflict.serverSnapshot).toEqual(remote);
    expect(restored.version).toBe(50);
    await changeOutbox(scope, d => chooseVersion(d, conflict, "mine"), ignore);
    const retry = await readOutbox(scope);
    expect(retry.pending[0].data.version).toBe(43);
    expect(retry.conflicts[0].retryOpId).toBe(retry.pending[0].opId);
    await changeOutbox(scope, d => acknowledge(d, retry.pending[0], ack), ignore);
    expect((await readOutbox(scope)).conflicts).toEqual([]);
  });

  it("选择服务器删除后清除本地事件及其所有待发项", async () => {
    await seed();
    await changeOutbox(scope, d => {
      acknowledge(d, first, {id:"e1", status:"not_found"});
      chooseVersion(d, d.conflicts[0], "server");
    }, ignore);
    const next = await readOutbox(scope);
    expect(next.events.size).toBe(0);
    expect(next.pending).toEqual([]);
  });
});
