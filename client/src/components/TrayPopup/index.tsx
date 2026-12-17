import { useEffect, useRef, useState } from "react";
import { useEventStore } from "../../stores/eventStore";
import { EventItem as EventItemCard } from "./EventItem";
import { QuickCreate } from "./QuickCreate";
import { EventEditor, type EditorTarget } from "../Calendar/EventEditor";
import { ContextMenuLayer } from "../ContextMenu";
import { showContextMenu, eventMenuEntries, item, sep, contextMenuIsOpen } from "../../stores/menuStore";
import { showMainWindow, hideTrayPopup } from "../../lib/tauri";
import { Calendar, Plus, Settings as SettingsIcon, X, ChevronLeft, ChevronRight } from "lucide-react";
import { format, addDays, isSameDay, parseISO, startOfDay } from "date-fns";
import { zhCN } from "date-fns/locale";
import { Settings } from "../Settings";
import { ConflictDialog } from "../ConflictDialog";
import { useConflicts } from "../../hooks/useConflicts";
import { useSyncExecutorStore } from "../../sync/syncExecutor";
import { overlapsRange } from "../../lib/eventUtils";
import type { EventItem } from "../../lib/types";

// 托盘状态行（US-013）：在线/离线、待同步数（syncExecutor.pending）、
// 最近错误摘要（lastError 截断）与「立即同步」按钮。纯展示，状态来源：
// navigator.onLine + eventStore.syncStatus + syncExecutor store。
function SyncStatusRow() {
  const syncStatus = useEventStore((s) => s.syncStatus);
  const pending = useSyncExecutorStore((s) => s.pending);
  const lastError = useSyncExecutorStore((s) => s.lastError);
  const online = navigator.onLine !== false && syncStatus !== "offline";
  const errText = lastError
    ? lastError.length > 40
      ? `${lastError.slice(0, 40)}…`
      : lastError
    : null;
  return (
    <div
      className="mincal-sync-status shrink-0 flex items-center gap-2 px-4 py-1.5 border-t"
      style={{ borderColor: "var(--border)" }}
      role="status"
    >
      <span
        className="mincal-sync-online text-xs"
        style={{ color: online ? "#10B981" : "var(--text-tertiary)" }}
      >
        {online ? "在线" : "离线"}
      </span>
      <span className="mincal-sync-pending text-xs" style={{ color: "var(--text-tertiary)" }}>
        待同步 {pending}
      </span>
      {errText && (
        <span
          className="mincal-sync-error text-xs truncate"
          style={{ color: "var(--warning)" }}
          title={lastError ?? undefined}
        >
          {errText}
        </span>
      )}
      <button
        className="ml-auto text-xs pressable shrink-0"
        style={{ color: "var(--accent)" }}
        onClick={() => void useEventStore.getState().syncNow()}
      >
        立即同步
      </button>
    </div>
  );
}

export function TrayPopup() {
  const { events, syncStatus, syncError, pendingCount, conflicts, currentUser } = useEventStore();
  const [showQuickCreate, setShowQuickCreate] = useState(false);
  const [baseDate, setBaseDate] = useState(new Date());
  // C04：区分"跟随今天"与手动浏览。手动翻日后不再自动校准；
  // 点"今天"或窗口重新获得焦点/跨过午夜时回到跟随。
  const followToday = useRef(true);
  useEffect(() => {
    const calibrate = () => {
      if (!followToday.current) return;
      const now = new Date();
      setBaseDate((prev) => (isSameDay(prev, now) ? prev : now));
    };
    window.addEventListener("focus", calibrate);
    document.addEventListener("visibilitychange", calibrate);
    const timer = setInterval(calibrate, 60_000);
    return () => {
      window.removeEventListener("focus", calibrate);
      document.removeEventListener("visibilitychange", calibrate);
      clearInterval(timer);
    };
  }, []);
  const goDay = (delta: number) => {
    followToday.current = false;
    setBaseDate((prev) => addDays(prev, delta));
  };
  const [showSettings, setShowSettings] = useState(false);
  const [showConflicts, setShowConflicts] = useState(false);
  const [editorTarget, setEditorTarget] = useState<EditorTarget | null>(null);
  // US-013：徽标读持久冲突表 mincal_conflicts；窗口获得焦点时刷新一次
  // 事件与状态（5s 内重复聚焦去重，避免频繁触发同步）。
  const { count: conflictCount, refresh: refreshConflicts } = useConflicts();
  const lastFocusRefresh = useRef(0);
  useEffect(() => {
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusRefresh.current < 5000) return;
      lastFocusRefresh.current = now;
      refreshConflicts();
      void useEventStore.getState().syncNow();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshConflicts]);

  /**
   * 收起小窗。真机走 Tauri 的 hide；纯浏览器 dev 没有原生窗口可藏，
   * 就沿用页脚“日历”按钮的既有回退约定退回 #/main，避免点击无反应成死按钮。
   */
  const hidePopup = async () => {
    const ok = await hideTrayPopup();
    if (!ok) window.location.hash = "#/main";
  };

  // Esc 收起小窗。必须避开浮层：设置 / 编辑器 / 快速新建各自用 useDialog 消费 Esc，
  // 这里若不加守卫，关掉设置的同一次按键会把整个小窗一起藏掉。
  const overlayOpenRef = useRef(false);
  overlayOpenRef.current = showQuickCreate || showSettings || editorTarget !== null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (contextMenuIsOpen() || overlayOpenRef.current) return;
      void hidePopup();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const openEdit = (ev: EventItem) => setEditorTarget({ mode: "edit", event: ev });
  const openMenuFor = (ev: EventItem, e: { clientX: number; clientY: number }) =>
    showContextMenu(
      eventMenuEntries(ev, {
        onEdit: openEdit,
        onDelete: openEdit,
      }),
      e.clientX,
      e.clientY
    );

  // Get events for a specific day, grouped
  const getEventsForDay = (day: Date) => {
    return events
      .filter((e) => {
        return overlapsRange(e, startOfDay(day), startOfDay(addDays(day, 1)));
      })
      // C10：按时间戳而非 ISO 字符串排序，避免 "05:00+00:00" 排在 "10:00+08:00" 前面；同刻按 ID 稳定排序。
      .sort((a, b) => {
        const diff = new Date(a.start_time).getTime() - new Date(b.start_time).getTime();
        return diff !== 0 ? diff : a.id.localeCompare(b.id);
      });
  };

  // Show today + next 2 days
  const days = [baseDate, addDays(baseDate, 1), addDays(baseDate, 2)];

  return (
    <div
      className="w-full h-dvh flex flex-col rounded-2xl overflow-hidden"
      style={{
        background: "var(--bg-secondary)",
        boxShadow: "var(--shadow-popup)",
        border: "1px solid var(--border)",
      }}
    >
      {/* Header */}
      <div data-tauri-drag-region className="shrink-0 flex items-center justify-between px-4 pt-3 pb-2 cursor-move" title="拖动此处移动窗口">
        <div data-tauri-drag-region className="flex items-center gap-2">
          <span data-tauri-drag-region className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            {format(baseDate, "M月d日 EEEE", { locale: zhCN })}
          </span>
          <span data-tauri-drag-region className="text-xs" style={{ color: "var(--text-tertiary)" }}>
            {format(baseDate, "yyyy")}
            <button
              className="ml-2 pressable px-1.5 py-0.5 rounded text-xs font-medium"
              style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
              onClick={() => { followToday.current = true; setBaseDate(new Date()); }}
            >今天</button>
          </span>
          {conflictCount > 0 && (
            <button
              className="mincal-conflict-badge pressable px-1.5 py-0.5 rounded text-xs font-medium"
              style={{ background: "var(--warning-soft)", color: "var(--warning)" }}
              aria-label={`未处理冲突 ${conflictCount}`}
              onClick={() => setShowConflicts(true)}
            >
              冲突 {conflictCount}
            </button>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            className="p-1 rounded-md pressable"
            style={{ color: "var(--text-tertiary)" }}
            aria-label="前一天"
            onClick={() => goDay(-1)}
          >
            <ChevronLeft size={16} />
          </button>
          <button
            className="p-1 rounded-md pressable"
            style={{ color: "var(--text-tertiary)" }}
            aria-label="后一天"
            onClick={() => goDay(1)}
          >
            <ChevronRight size={16} />
          </button>
          <button
            className="p-1 rounded-md pressable"
            style={{ color: "var(--text-tertiary)" }}
            aria-label="快速新建日程"
            onClick={() => setShowQuickCreate(true)}
          >
            <Plus size={16} />
          </button>
          <button
            className="p-1 rounded-md pressable"
            style={{ color: "var(--text-tertiary)" }}
            aria-label="隐藏小窗"
            title="隐藏小窗（点托盘图标可再次打开）"
            onClick={() => void hidePopup()}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* Quick Create */}
      {showQuickCreate && <QuickCreate date={baseDate} onClose={() => setShowQuickCreate(false)} />}

      {syncError && <div role="alert" className="px-3 py-2 text-xs" style={{ color: "var(--warning)", background: "var(--bg-tertiary)" }}>
        {syncError} {pendingCount > 0 && `（${pendingCount} 项待上传）`}
        <button className="ml-2 underline" onClick={() => void useEventStore.getState().syncNow()}>重试</button>
      </div>}
      {syncStatus === "conflict" && <div role="alert" className="px-3 py-2 text-xs flex items-center" style={{ color: "var(--warning)", background: "var(--warning-soft)" }}>
        有 {conflicts.length} 个日程与服务器版本冲突
        <button className="ml-2 underline" onClick={() => setShowConflicts(true)}>查看冲突</button>
      </div>}
      {/* Event List */}
      <div className="flex-1 min-h-0 overflow-y-auto px-3 pb-2 space-y-1">
        {days.map((day) => {
          const dayEvents = getEventsForDay(day);
          return (
            <div key={day.toISOString()}>
              <div
                className="text-xs font-medium px-2 py-1.5 sticky top-0"
                style={{
                  color: isSameDay(day, new Date()) ? "var(--accent)" : "var(--text-tertiary)",
                  background: "var(--bg-secondary)",
                }}
              >
                {isSameDay(day, new Date()) ? "今天" : format(day, "M月d日 EEE", { locale: zhCN })}
                {dayEvents.length > 0 && (
                  <span className="ml-1" style={{ color: "var(--text-tertiary)" }}>({dayEvents.length})</span>
                )}
              </div>
              {dayEvents.length === 0 ? (
                <div className="text-xs px-3 py-2" style={{ color: "var(--text-tertiary)" }}>
                  暂无安排
                </div>
              ) : (
                dayEvents.map((e) => (
                  <EventItemCard
                    key={e.id}
                    event={e}
                    isToday={isSameDay(parseISO(e.start_time), new Date())}
                    onEdit={openEdit}
                    onMenu={openMenuFor}
                  />
                ))
              )}
            </div>
          );
        })}
      </div>

      {/* 状态行：在线/离线、待同步数、最近错误摘要、立即同步 */}
      <SyncStatusRow />

      {/* Footer */}
      <div
        className="shrink-0 flex items-center justify-between px-4 py-2 border-t"
        style={{ borderColor: "var(--border)" }}
      >
        <div className="flex items-center gap-1.5">
          <button
            className="flex items-center gap-1.5 pressable"
            aria-label={syncStatus === "conflict" ? "查看同步冲突" : "同步状态"}
            onClick={() => syncStatus === "conflict" && setShowConflicts(true)}
          >
            <div
              className="w-2 h-2 rounded-full"
              style={{
                background: syncStatus === "local" ? "#8E8E93" : syncStatus === "synced" ? "#10B981" : syncStatus === "syncing" ? "#F59E0B" : syncStatus === "conflict" ? "#F97316" : "var(--danger)",
              }}
            />
            <span className="text-xs" style={{ color: "var(--text-tertiary)" }}>
              {syncStatus === "local" ? "本地" : syncStatus === "synced" ? "已同步" : syncStatus === "syncing" ? "同步中" : syncStatus === "conflict" ? "有冲突" : syncStatus === "error" ? "同步失败" : "离线"}
              {pendingCount > 0 && ` (${pendingCount} 待同步)`}
            </span>
          </button>
        </div>
        <div className="flex items-center gap-2">
          <button
            className="text-xs pressable flex items-center gap-1"
            style={{ color: "var(--text-tertiary)" }}
            onClick={async () => {
              // 通过 Tauri 打开完整日历窗口；纯浏览器环境下退化为 hash 路由
              const ok = await showMainWindow();
              if (!ok) window.location.hash = "#/main";
            }}
          >
            <Calendar size={12} />
            日历
          </button>
          <button
            className="text-xs pressable"
            style={{ color: "var(--text-tertiary)" }}
            aria-label="设置"
            onClick={() => setShowSettings(true)}
          >
            <SettingsIcon size={12} />
          </button>
        </div>
      </div>

      {/* Settings overlay */}
      {showSettings && <Settings onClose={() => setShowSettings(false)} />}

      {/* 冲突解决对话框：数据源为持久冲突表 mincal_conflicts */}
      {showConflicts && <ConflictDialog onClose={() => setShowConflicts(false)} />}

      {/* 事件编辑器：点击 / 右键 → 编辑，可直接修改标题与时间 */}
      {editorTarget && (
        <EventEditor target={editorTarget} onClose={() => setEditorTarget(null)} />
      )}

      {/* 托盘窗口自己的右键菜单，屏蔽 WebView2 默认浏览器菜单 */}
      <ContextMenuLayer
        defaultEntries={() => [
          item("quick_create", "快速新建事件", () => setShowQuickCreate(true)),
          item("open_main", "打开完整日历", () => {
            void showMainWindow();
          }),
          sep(),
          item("settings", "设置…", () => setShowSettings(true)),
        ]}
      />
    </div>
  );
}
