import { AlertTriangle, Cloud, CloudOff, Loader2, HardDrive, RefreshCw } from "lucide-react";
import { useEventStore } from "../stores/eventStore";

export function SyncStatus({ onOpen, compact = false }: {
  onOpen: (conflict: boolean) => void;
  compact?: boolean;
}) {
  const status = useEventStore(s => s.syncStatus);
  const pending = useEventStore(s => s.pendingCount);
  const count = useEventStore(s => s.conflicts.length);
  const lastSync = useEventStore(s => s.lastSyncAt);
  const enabled = useEventStore(s => s.syncEnabled);
  const error = useEventStore(s => s.syncError);
  const dayTime = lastSync ? new Date(lastSync).toLocaleTimeString("zh-CN", {hour:"2-digit", minute:"2-digit"}) : "";
  const label = count ? `${count} 项冲突` : status === "local" ? "仅本机" :
    status === "offline" ? "离线" : status === "syncing" ? "同步中" :
    status === "error" ? "同步异常" : pending ? "待同步" : "已同步";
  const Icon = count || error ? AlertTriangle : status === "local" ? HardDrive :
    status === "offline" ? CloudOff : status === "syncing" ? Loader2 : Cloud;
  return (
    <div className="sync-actions">
      <button type="button" className="sync-summary" data-state={count ? "conflict" : status}
        aria-label={count ? (compact ? `未处理冲突 ${count}` : "查看同步冲突") : "同步状态"}
        title={error || (dayTime ? "上次同步 " + dayTime : "查看同步设置")}
        onClick={() => onOpen(count > 0)}>
        <Icon size={15} aria-hidden />
        <span aria-live="polite">{label}{pending > 0 && !count && ` · ${pending} 项`}</span>
      </button>
      {compact && enabled && <button className="icon-action" aria-label="立即同步" title="立即同步"
        disabled={status === "syncing"} onClick={() => void useEventStore.getState().syncNow()}>
        <RefreshCw size={14} />
      </button>}
    </div>
  );
}

export function SyncAlert() {
  const error = useEventStore(s => s.syncError);
  const pending = useEventStore(s => s.pendingCount);
  const changed = useEventStore(s => s.sessionChanged);
  const enabled = useEventStore(s => s.syncEnabled);
  if (!error) return null;
  if (changed) return <div role="alert" className="sync-alert">另一窗口已切换账号，请复制草稿。关闭表单后将自动重新加载。</div>;
  return <div role="alert" className="sync-alert">
    <span title={error}>{error}{pending > 0 && `（${pending} 项待上传）`}</span>
    <button onClick={() => enabled ? void useEventStore.getState().syncNow() : window.location.reload()}>
      {enabled ? "重试" : "重新加载"}
    </button>
  </div>;
}
