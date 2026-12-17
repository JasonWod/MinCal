import { useState } from "react";
import { useConflicts } from "../hooks/useConflicts";
import { useDialog } from "../hooks/useDialog";
import { loadConflicts } from "../sync/outbox";
import { AlertTriangle, X } from "lucide-react";
import { format, parseISO } from "date-fns";

// 同步冲突解决对话框（US-013）。
//
// 数据源为持久冲突表 mincal_conflicts（经 useConflicts hook）：
// 并排展示「本地版本」与「服务器版本」的标题、开始/结束时间与全天标记，
// 用户选择后写回并出队：
//   保留本地 → localUpdate（本地快照覆盖，再按新版本号重传）
//   采用远端 → localRestore（丢弃本地修改，采用服务器版本号）

function fmtTime(value: unknown): string {
  if (value === undefined || value === null || value === "") return "—";
  try {
    return format(parseISO(String(value)), "M月d日 HH:mm");
  } catch {
    return String(value);
  }
}

function VersionColumn({
  title,
  snapshot,
  highlight,
}: {
  title: string;
  snapshot: Record<string, unknown>;
  highlight?: boolean;
}) {
  const allDay = snapshot.all_day === true;
  return (
    <div
      className="mincal-conflict-column rounded-lg p-2.5 text-xs"
      style={{
        background: "var(--bg-tertiary)",
        border: highlight ? "1px dashed var(--warning)" : "1px solid var(--border)",
      }}
    >
      <div className="font-medium mb-1" style={{ color: highlight ? "var(--warning)" : "var(--text-secondary)" }}>
        {title}
      </div>
      <div style={{ color: "var(--text-primary)" }}>{snapshot.title ? String(snapshot.title) : "（无标题）"}</div>
      <div className="mt-1" style={{ color: "var(--text-tertiary)" }}>
        {fmtTime(snapshot.start_time)} – {fmtTime(snapshot.end_time)}
      </div>
      {allDay && (
        <span
          className="mt-1 inline-block px-1.5 py-0.5 rounded"
          style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
        >
          全天
        </span>
      )}
    </div>
  );
}

export function ConflictDialog({ onClose }: { onClose: () => void }) {
  const { conflicts, refresh, resolveLocal, resolveRemote } = useConflicts();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const dialogRef = useDialog(onClose);

  const conflict = conflicts[0];
  if (!conflict) return null;
  const local = (conflict.localSnapshot ?? {}) as Record<string, unknown>;
  const server = (conflict.serverSnapshot ?? {}) as Record<string, unknown>;

  const run = async (action: "local" | "remote") => {
    setBusy(true);
    setMessage("");
    try {
      if (action === "local") await resolveLocal(conflict);
      else await resolveRemote(conflict);
      if (loadConflicts().length === 0) onClose();
      else setMessage("仍有冲突未解决，请继续处理。");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "操作失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "var(--scrim)" }}
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="同步冲突"
        tabIndex={-1}
        className="w-[440px] max-w-[calc(100vw-16px)] max-h-[calc(100vh-16px)] rounded-2xl overflow-hidden flex flex-col"
        style={{
          background: "var(--bg-secondary)",
          boxShadow: "var(--shadow-popup)",
          border: "1px solid var(--border)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 flex items-center justify-between px-4 pt-3 pb-2">
          <span className="text-sm font-semibold flex items-center gap-1.5" style={{ color: "var(--warning)" }}>
            <AlertTriangle size={14} /> 同步冲突（{conflicts.length}）
          </span>
          <button aria-label="关闭冲突对话框" className="pressable" style={{ color: "var(--text-tertiary)" }} onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-4 pb-4">
          <p className="text-xs mb-3" style={{ color: "var(--text-secondary)" }}>
            这个日程在其他设备上被修改过。请选择保留哪个版本：
          </p>

          <div className="grid grid-cols-2 gap-2 mb-3" data-testid="conflict-columns">
            <VersionColumn title="本地版本" snapshot={local} highlight />
            <VersionColumn
              title={`服务器版本 v${server.version ?? "?"}`}
              snapshot={server}
            />
          </div>

          {message && (
            <p role="status" className="text-xs mb-2" style={{ color: "var(--warning)" }}>
              {message}
            </p>
          )}

          <div className="flex flex-col gap-1.5">
            <button
              className="mincal-resolve-local w-full py-2 rounded-lg text-xs font-medium text-white pressable disabled:opacity-60"
              style={{ background: "var(--accent)" }}
              disabled={busy}
              onClick={() => void run("local")}
            >
              保留本地（覆盖服务器）
            </button>
            <button
              className="mincal-resolve-remote w-full py-2 rounded-lg text-xs pressable disabled:opacity-60"
              style={{ border: "1px solid var(--border)", color: "var(--text-primary)" }}
              disabled={busy}
              onClick={() => void run("remote")}
            >
              采用远端（丢弃本地修改）
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}