import { useCallback, useState } from "react";
import { loadConflicts, removeConflict, type ConflictRecord } from "../sync/outbox";
import { useEventStore } from "../stores/eventStore";

// 冲突表 hooks（US-013）。
//
// 数据源是 outbox.ts 的持久冲突表（localStorage 键 mincal_conflicts），
// 序列化与存储键都复用 outbox 模块，不在这里重复实现。
//
// 解决方式（故事验收标准）：
//  - 保留本地 → localUpdate(id, 本地快照中的事件字段)，再以本地版本重传；
//  - 采用远端 → localRestore(id, { version: 服务器版本号 })，丢弃本地修改。
// 两种选择都会把该记录从冲突表出队，并同步清理 eventStore 内存中的冲突列表。

/** localSnapshot 里混有 outbox 元数据（op/seq/enqueuedAt 等），只取事件字段 */
const EVENT_FIELDS = [
  "title",
  "description",
  "start_time",
  "end_time",
  "location",
  "color",
  "visibility",
  "all_day",
] as const;

export function eventFieldsOf(snapshot: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of EVENT_FIELDS) {
    if (key in snapshot) out[key] = snapshot[key];
  }
  return out;
}

export function useConflicts() {
  const [conflicts, setConflicts] = useState<ConflictRecord[]>(() => loadConflicts());

  /** 重新从持久冲突表读取（解决一条后 / 窗口聚焦时调用） */
  const refresh = useCallback(() => setConflicts(loadConflicts()), []);

  /** 出队一条冲突：写回持久表 + 清理 eventStore 内存冲突 */
  const dequeue = useCallback((id: string) => {
    removeConflict(id);
    useEventStore.setState((s) => ({
      conflicts: s.conflicts.filter((c) => c.id !== id),
    }));
    setConflicts(loadConflicts());
  }, []);

  /** 保留本地：用本地快照覆盖（经 localUpdate，走执行器串行） */
  const resolveLocal = useCallback(
    async (rec: ConflictRecord) => {
      await useEventStore.getState().localUpdate(rec.id, eventFieldsOf(rec.localSnapshot));
      dequeue(rec.id);
    },
    [dequeue]
  );

  /** 采用远端：丢弃本地修改，按服务器版本号回写 */
  const resolveRemote = useCallback(
    async (rec: ConflictRecord) => {
      const version = rec.serverSnapshot?.version;
      await useEventStore.getState().localRestore(
        rec.id,
        version !== undefined ? { version } : {}
      );
      dequeue(rec.id);
    },
    [dequeue]
  );

  return { conflicts, count: conflicts.length, refresh, resolveLocal, resolveRemote };
}