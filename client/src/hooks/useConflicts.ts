import { useEventStore } from "../stores/eventStore";
import type { ConflictRecord } from "../sync/outbox";

// 所有入口都使用同一工作区快照。操作携带用户刚刚看到的冲突，避免
// 另一窗口解决第一条后，原窗口误操作下一条。
export function useConflicts() {
  const conflicts = useEventStore((s) => s.conflicts);
  const refresh = useEventStore((s) => s.refreshWorkspace);
  const resolve = useEventStore((s) => s.resolveConflict);
  return {
    conflicts, count: conflicts.length, refresh,
    resolveLocal: (record: ConflictRecord) => resolve("mine", record),
    resolveRemote: (record: ConflictRecord) => resolve("server", record),
  };
}
