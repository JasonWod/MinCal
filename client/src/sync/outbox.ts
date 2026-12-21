import { commitWorkspace, getAllLocalEvents, LOCAL_SCOPE, readWorkspace } from "../lib/localStore";
import type { EventItem } from "../lib/types";
import { syncExecutor } from "./syncExecutor";

export type ChangeOp = "create" | "update" | "delete";
export interface OutboxEntry {
  opId: string;
  op: ChangeOp;
  data: Record<string, unknown> & { id: string };
}

export interface ConflictRecord {
  id: string;
  op: ChangeOp;
  server_version: number;
  localSnapshot: Partial<EventItem>;
  serverSnapshot: Partial<EventItem>;
  /** 本地队列头在确认前仍被保留。 */
  at: number;
  retryOpId?: string;
}

export interface Workspace {
  scope: string;
  revision: number;
  version: number;
  events: Map<string, EventItem>;
  pending: OutboxEntry[];
  conflicts: ConflictRecord[];
}

export function accountScope(server: string, userId: string): string {
  return userId === "local" ? LOCAL_SCOPE : JSON.stringify([server, userId]);
}

export function queued(op: ChangeOp, data: OutboxEntry["data"]): OutboxEntry {
  return { opId: crypto.randomUUID(), op, data };
}

// v0.3 以前 mincal_outbox 混有纯本机数据，没有账号信息，且会截断。
// 只迁移旧同步引擎实际发送的账号队列。旧副本保留，不跨账号猜测归属。
export function getDroppedCount(): number {
  try { return Number(JSON.parse(localStorage.getItem("mincal_outbox") || "{}").dropped) || 0; }
  catch { return 0; }
}

async function importLegacy(workspace: Workspace) {
  if (workspace.scope === LOCAL_SCOPE) return;
  const [server, userId] = JSON.parse(workspace.scope) as [string, string];
  const pending = JSON.parse(localStorage.getItem(`mincal_pending:${server}:${userId}`) || "[]");
  if (!Array.isArray(pending) || pending.some((c) =>
    !["create", "update", "delete"].includes(c?.op) || !c.data?.id
  )) throw new Error("旧版待上传记录无法读取，已保留原数据");
  workspace.pending = pending.map((c) => queued(c.op, c.data));
  // 仅恢复明确属于本账号待发操作的旧副本。其他账号事件等待拉取，
  // 防止把全局缓存中的旧数据带入另一台服务器。
  const ids = new Set(workspace.pending.map((c) => c.data.id));
  if (ids.size === 0) return;
  for (const event of await getAllLocalEvents()) {
    if (ids.has(event.id) && event.owner_id === userId) workspace.events.set(event.id, event);
  }
  // 旧冲突表只含摘要。未解决的操作会重新推送，由服务端重新判定冲突。
}

let cache: Workspace | undefined;

function encode(workspace: Workspace) {
  const { version, pending, conflicts } = workspace;
  return JSON.stringify({ version, pending, conflicts });
}

async function read(scope: string): Promise<Workspace> {
  const cached = cache?.scope === scope ? cache : undefined;
  const snapshot = await readWorkspace(scope, cached?.revision);
  if (!snapshot) return cached!;
  const { revision, body, events } = snapshot;
  const data = body === undefined ? { version: 0, pending: [], conflicts: [] } : JSON.parse(body);
  if (!Array.isArray(data.pending) || !Array.isArray(data.conflicts) || !Number.isSafeInteger(data.version)) {
    throw new Error("本地同步数据损坏，请先恢复备份");
  }
  const workspace: Workspace = { ...data, scope, revision, events: new Map(events.map((e) => [e.id, e])) };
  if (revision === 0) {
    await importLegacy(workspace);
    if (!await commitWorkspace(scope, 0, encode(workspace),
      scope === LOCAL_SCOPE ? [] : Array.from(workspace.events.values()), [])) {
      return read(scope);
    }
    workspace.revision = 1;
  }
  cache = workspace;
  return workspace;
}

export const WORKSPACE_CHANGE = "mincal_workspace_changed";

/** 只广播工作区和修订号，不向其他窗口复制日程内容。 */
function notify({ scope, revision }: Pick<Workspace, "scope" | "revision">) {
  try { localStorage.setItem(WORKSPACE_CHANGE, JSON.stringify({ scope, revision })); }
  catch { /* 焦点恢复时也会重新读库 */ }
}

export function readOutbox(scope: string): Promise<Workspace> {
  return syncExecutor.enqueue(() => read(scope));
}

/**
 * 执行器只串行本地读写，网络请求永远在事务和执行器外等待。
 * change 可被重复执行，必须同步、无副作用，记录仅允许替换，禁止原地修改。
 */
export function changeOutbox(
  scope: string, change: (draft: Workspace, source?: Map<string, EventItem>) => void,
  publish: (workspace: Workspace) => void,
  transferActive?: () => boolean
): Promise<void> {
  return syncExecutor.enqueue(async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const source = transferActive ? await read(LOCAL_SCOPE) : undefined;
      const old = await read(scope);
      const draft = {
        ...old, events: new Map(old.events), pending: [...old.pending], conflicts: [...old.conflicts],
      };
      const remaining = source && new Map(source.events);
      change(draft, remaining);
      const updates = Array.from(draft.events.values()).filter((e) => old.events.get(e.id) !== e);
      const removals = Array.from(old.events.keys()).filter((id) => !draft.events.has(id));
      const body = encode(draft);
      if (!updates.length && !removals.length && body === encode(old)) {
        publish(old);
        return;
      }
      const transfer = transferActive && source ? {
        revision: source.revision, active: transferActive,
        ids: Array.from(source.events.keys()).filter(id => !remaining!.has(id)),
      } : undefined;
      if (await commitWorkspace(scope, old.revision, body, updates, removals, transfer)) {
        if (transfer) notify({ scope: LOCAL_SCOPE, revision: transfer.revision + 1 });
        draft.revision++;
        cache = draft;
        publish(draft);
        notify(draft);
        return;
      }
    }
    throw new Error("另一个窗口正在修改日程，请重试");
  });
}
