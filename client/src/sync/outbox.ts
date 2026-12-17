// 持久 Outbox（US-009 / S02）。
//
// 纯数据层：把待同步的本地操作持久化到 localStorage（键 mincal_outbox），
// 重启后由 store 初始化时重新加载，未同步的操作不丢失。
//
// 设计约束：
//  - 所有 localStorage 读写都包 try/catch：隐私模式 / 存储不可用时降级为
//    “仅内存生效”，绝不抛异常打断本地优先流程；
//  - 上限默认 DEFAULT_OUTBOX_LIMIT 条，超限时丢弃最旧一条并累计 dropped
//    计数（store 暴露 droppedCount 供 UI 提示用户）；
//  - localDelete 产生 tombstone：{ op: 'delete', deleted: true, ... }，
//    localRestore 收到服务器覆盖时清除对应 tombstone。

export const OUTBOX_KEY = "mincal_outbox";
export const CONFLICTS_KEY = "mincal_conflicts";

/** 上限默认值；测试可经 setOutboxLimit 调整 */
export const DEFAULT_OUTBOX_LIMIT = 1000;

export interface OutboxEntry {
  op: "create" | "update" | "delete";
  /** tombstone 标记：delete 操作恒为 true */
  deleted: boolean;
  data: Record<string, unknown>;
  /** 入队序号（单调递增，用于稳定排序） */
  seq: number;
  enqueuedAt: number;
}

interface OutboxFile {
  items: OutboxEntry[];
  dropped: number;
  seq: number;
}

/** 冲突表条目：供后续冲突对话框展示“本地 vs 服务器”快照 */
export interface ConflictRecord {
  id: string;
  op: string;
  /** 本地待上传快照 */
  localSnapshot: Record<string, unknown>;
  /** 服务器侧快照（至少含冲突版本号） */
  serverSnapshot: { version?: number };
  at: number;
}

let limit = DEFAULT_OUTBOX_LIMIT;

/** 调整上限（测试与配置用）；至少为 1 */
export function setOutboxLimit(n: number): void {
  limit = Math.max(1, Math.floor(n));
}

export function getOutboxLimit(): number {
  return limit;
}

function emptyFile(): OutboxFile {
  return { items: [], dropped: 0, seq: 0 };
}

function read(): OutboxFile {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    if (!raw) return emptyFile();
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.items)) return emptyFile();
    return {
      items: parsed.items as OutboxEntry[],
      dropped: Number(parsed.dropped) || 0,
      seq: Number(parsed.seq) || (parsed.items as OutboxEntry[]).length,
    };
  } catch {
    // 存储不可用或数据损坏：按空 outbox 处理，不崩溃。
    return emptyFile();
  }
}

function write(f: OutboxFile): void {
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(f));
  } catch {
    // 隐私模式 / 配额满：仅内存生效（本次调用内数据一致，不抛异常）。
  }
}

/** 加载全部待同步操作（store 初始化 / 重启恢复用） */
export function loadOutbox(): OutboxEntry[] {
  return read().items;
}

export function countOutbox(): number {
  return read().items.length;
}

/** 因超上限被丢弃的累计条数 */
export function getDroppedCount(): number {
  return read().dropped;
}

/**
 * 追加一条待同步操作；若追加后超过上限，丢弃最旧一条并累加 dropped。
 * 返回新入队的条目。
 */
export function appendOutbox(op: OutboxEntry["op"], data: Record<string, unknown>): OutboxEntry {
  const f = read();
  f.seq += 1;
  const entry: OutboxEntry = {
    op,
    deleted: op === "delete",
    data,
    seq: f.seq,
    enqueuedAt: Date.now(),
  };
  f.items.push(entry);
  while (f.items.length > limit) {
    f.items.shift();
    f.dropped += 1;
  }
  write(f);
  return entry;
}

/**
 * 移除第一条匹配的操作（推送成功后出队）。
 * 返回是否命中；同一事件多次修改时按入队顺序移除最早一条。
 */
export function removeOutboxEntry(id: string, op?: OutboxEntry["op"]): boolean {
  const f = read();
  const idx = f.items.findIndex(
    (e) => String(e.data?.id ?? "") === id && (!op || e.op === op)
  );
  if (idx < 0) return false;
  f.items.splice(idx, 1);
  write(f);
  return true;
}

/** 清除某事件的删除 tombstone（localRestore 收到服务器覆盖时调用） */
export function clearTombstone(id: string): boolean {
  return removeOutboxEntry(id, "delete");
}

export function clearOutbox(): void {
  write(emptyFile());
}

// --- 冲突表（mincal_conflicts） ---

function readConflicts(): ConflictRecord[] {
  try {
    const raw = localStorage.getItem(CONFLICTS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as ConflictRecord[]) : [];
  } catch {
    return [];
  }
}

function writeConflicts(list: ConflictRecord[]): void {
  try {
    localStorage.setItem(CONFLICTS_KEY, JSON.stringify(list));
  } catch {
    /* 存储不可用时静默降级，不阻断同步主流程 */
  }
}

/**
 * 记录一条冲突（409 / version 不匹配）：同一 id 只保留最新一条，
 * 避免冲突表无限增长。
 */
export function recordConflict(rec: ConflictRecord): void {
  const list = readConflicts();
  writeConflicts([...list.filter((c) => c.id !== rec.id), rec]);
}

/** 用户解决某条冲突后出队（US-013）：同一 id 的记录被移除 */
export function removeConflict(id: string): void {
  writeConflicts(readConflicts().filter((c) => c.id !== id));
}

export function loadConflicts(): ConflictRecord[] {
  return readConflicts();
}

export function clearConflicts(): void {
  try {
    localStorage.removeItem(CONFLICTS_KEY);
  } catch {
    /* ignore */
  }
}