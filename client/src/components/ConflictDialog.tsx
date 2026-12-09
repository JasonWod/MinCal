import { useState } from "react";
import { useEventStore } from "../stores/eventStore";
import { useDialog } from "../hooks/useDialog";
import { AlertTriangle, X } from "lucide-react";
import { format } from "date-fns";

// 同步冲突解决对话框。
//
// 当服务器返回 "conflict"（本地版本落后于服务器）时，事件停留在待上传队列里，
// 用户在这里看到"我的版本 vs 服务器版本"的对照，并选择：
//   保留我的 —— 用本地内容覆盖服务器（先取回最新版本号再重推）
//   采用服务器 —— 丢弃本地未上传的修改，改用服务器版本
//   合并 —— 打开编辑器手动修改后，按"保留我的"方式重推
export function ConflictDialog({ onClose }: { onClose: () => void }) {
  const { conflicts, events, selfId, syncStatus } = useEventStore();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const conflict = conflicts[0];
  const local = events.find((e) => e.id === conflict?.id);
  const dialogRef = useDialog(onClose);

  if (!conflict) return null;

  const run = async (action: "mine" | "server" | "merge") => {
    setBusy(true);
    setMessage("");
    try {
      if (action === "server") {
        await useEventStore.getState().resolveConflict("server");
        onClose();
      } else if (action === "merge") {
        // 合并 = 手动编辑后按"保留我的"重推；先关闭对话框打开编辑器。
        onClose();
        window.dispatchEvent(new CustomEvent("mincal:resolve-merge", { detail: conflict.id }));
      } else {
        await useEventStore.getState().resolveConflict("mine");
        setMessage(useEventStore.getState().syncStatus === "conflict"
          ? "仍有冲突未解决，请继续处理。"
          : "已按你的版本重新上传。");
        if (useEventStore.getState().syncStatus !== "conflict") onClose();
      }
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
        className="w-[420px] max-w-[calc(100vw-16px)] max-h-[calc(100vh-16px)] rounded-2xl overflow-hidden flex flex-col"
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
            这个日程在其他设备上被修改过，本地还有未上传的修改。请选择如何处理：
          </p>

          <div className="grid grid-cols-2 gap-2 mb-3">
            <div className="rounded-lg p-2.5 text-xs" style={{ background: "var(--bg-tertiary)", border: "1px dashed var(--warning)" }}>
              <div className="font-medium mb-1" style={{ color: "var(--warning)" }}>我的版本</div>
              <div style={{ color: "var(--text-primary)" }}>{local?.title || "（已删除）"}</div>
              <div className="mt-1" style={{ color: "var(--text-tertiary)" }}>
                {local ? `${format(local.start_time, "M月d日 HH:mm")} – ${format(local.end_time, "HH:mm")}` : "本地已无此日程"}
              </div>
              {local?.location && <div className="mt-0.5" style={{ color: "var(--text-tertiary)" }}>{local.location}</div>}
            </div>
            <div className="rounded-lg p-2.5 text-xs" style={{ background: "var(--bg-tertiary)" }}>
              <div className="font-medium mb-1" style={{ color: "var(--text-secondary)" }}>服务器版本</div>
              <div style={{ color: "var(--text-primary)" }}>版本号 {conflict.server_version}</div>
              <div className="mt-1" style={{ color: "var(--text-tertiary)" }}>
                {local ? `本地版本 ${local.version}，落后于服务器` : "本地已删除，服务器仍有记录"}
              </div>
            </div>
          </div>

          {message && <p role="status" className="text-xs mb-2" style={{ color: "var(--warning)" }}>{message}</p>}

          <div className="flex flex-col gap-1.5">
            <button
              className="w-full py-2 rounded-lg text-xs font-medium text-white pressable disabled:opacity-60"
              style={{ background: "var(--accent)" }}
              disabled={busy || syncStatus === "syncing"}
              onClick={() => void run("mine")}
            >
              保留我的（覆盖服务器）
            </button>
            <button
              className="w-full py-2 rounded-lg text-xs pressable disabled:opacity-60"
              style={{ border: "1px solid var(--border)", color: "var(--text-primary)" }}
              disabled={busy || syncStatus === "syncing"}
              onClick={() => void run("server")}
            >
              采用服务器版本（丢弃我的修改）
            </button>
            <button
              className="w-full py-2 rounded-lg text-xs pressable disabled:opacity-60"
              style={{ border: "1px solid var(--border)", color: "var(--text-primary)" }}
              disabled={busy || syncStatus === "syncing"}
              onClick={() => void run("merge")}
            >
              合并（手动编辑后上传）
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}