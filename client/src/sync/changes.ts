import type { EventItem, PushResult, SyncResult } from "../lib/types";
import { type ConflictRecord, type OutboxEntry, queued, type Workspace } from "./outbox";

type Ack = PushResult["results"][number];

export function eventFields(event: Partial<EventItem>) {
  const { title, description, location, color, start_time, end_time, all_day, visibility, recurrence, reminder_min } = event;
  return { title, description, location, color, start_time, end_time, all_day, visibility, recurrence, reminder_min };
}

export function validRange(event: EventItem) {
  if (!(Date.parse(event.end_time) > Date.parse(event.start_time))) {
    throw new Error("日程时间无效，结束时间必须晚于开始时间");
  }
}

export function sameEvent(a: EventItem, b: EventItem) {
  return a.id === b.id && a.owner_id === b.owner_id && a.version === b.version &&
    a.updated_at === b.updated_at && JSON.stringify(eventFields(a)) === JSON.stringify(eventFields(b));
}

/** 应答只处理本次发出的那一条。若另一窗口已处理或已解决冲突，则直接忽略。 */
export function acknowledge(draft: Workspace, sent: OutboxEntry, result: Ack) {
  const { id } = sent.data;
  const entry = draft.pending.find((item) => item.data.id === id);
  if (entry?.opId !== sent.opId || entry.data.version !== sent.data.version) return;
  if (result.id !== id) throw new Error("服务器回执与待上传事件不匹配");
  const event = draft.events.get(id);
  if (result.status === "conflict" || (result.status === "not_found" && sent.op === "update")) {
    const deleted = result.status === "not_found";
    const version = result.server_version ?? 0;
    const conflict: ConflictRecord = {
      id, op: sent.op, server_version: version,
      localSnapshot: event ?? { id, deleted: true },
      serverSnapshot: { id, version, deleted },
      at: Date.now(),
    };
    draft.conflicts = [...draft.conflicts.filter((row) => row.id !== id), conflict];
    return;
  }
  draft.pending = draft.pending.filter((item) => item.opId !== sent.opId);
  draft.conflicts = draft.conflicts.filter((row) => row.id !== id);
  // 只改服务器基线，不得用请求发出时的旧日程覆盖从其他窗口或本地收到的新内容。
  const version = result.version;
  if (version) {
    const index = draft.pending.findIndex((item) => item.data.id === id);
    if (index >= 0) {
      const next = draft.pending[index];
      draft.pending[index] = { ...next, data: { ...next.data, version } };
    } else if (event) {
      draft.events.set(id, { ...event, version });
    }
  }
}

/** 游标随增量写入一起提交，冲突远端正文也必须保留。 */
export function applyPull(draft: Workspace, result: SyncResult, selfId: string) {
  if (result.version < draft.version) return;
  const pendingIds = new Set(draft.pending.map((item) => item.data.id));
  for (const row of result.events) {
    if (pendingIds.has(row.id)) {
      draft.conflicts = draft.conflicts.map((conflict) => {
        if (conflict.id !== row.id || row.version < conflict.server_version) return conflict;
        return { ...conflict, server_version: row.version, serverSnapshot: row };
      });
      continue;
    }
    const current = draft.events.get(row.id);
    if (current && current.version > row.version) continue;
    if (row.deleted || (row.visibility === "private" && row.owner_id !== selfId)) {
      draft.events.delete(row.id);
    } else if (!current || row.version !== current.version || row.updated_at !== current.updated_at) {
      draft.events.set(row.id, row);
    }
  }
  draft.version = result.version;
}

export function hasRemote(conflict: ConflictRecord) {
  const row = conflict.serverSnapshot;
  return row.deleted || !!(row.owner_id && row.title && row.start_time && row.end_time && row.version);
}

export function chooseVersion(
  draft: Workspace, expected: ConflictRecord, action: "server" | "mine",
) {
  const { id } = expected;
  const conflict = draft.conflicts.find((row) => row.id === id);
  if (!conflict || JSON.stringify(conflict) !== JSON.stringify(expected)) {
    throw new Error("冲突内容已更新，请核对后再选择");
  }
  const local = draft.events.get(id);
  const remote = conflict.serverSnapshot;
  draft.pending = draft.pending.filter((item) => item.data.id !== id);
  draft.conflicts = draft.conflicts.filter((row) => row.id !== id);
  if (action === "server") {
    if (!hasRemote(conflict)) throw new Error("尚未取到服务器内容，请联网后重试");
    if (remote.deleted) draft.events.delete(id);
    else draft.events.set(id, remote as EventItem);
    return;
  }
  if (remote.deleted) {
    // 原 UUID 在服务器仍为删除标记，按用户选择另存为新的日程。
    if (!local) return;
    const copy = { ...local, id: crypto.randomUUID(), version: 1 };
    draft.events.delete(id);
    draft.events.set(copy.id, copy);
    draft.pending.push(queued("create", { ...eventFields(copy), id: copy.id }));
    return;
  }
  if (!conflict.server_version) throw new Error("未能确认服务器版本，请稍后重试");
  const version = conflict.server_version;
  const next = local
    ? queued("update", { ...eventFields(local), id, version })
    : queued("delete", { id, version });
  // 在匹配的应答落盘前保留冲突，网络中断时用户仍可看到原来的两份内容。
  draft.pending.push(next);
  draft.conflicts.push({ ...conflict, retryOpId: next.opId });
}
