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
import { SyncAlert, SyncStatus } from "../SyncStatus";
import { UpdateNotice } from "../DesktopUpdate";
import { isOtherBusy, overlapsRange } from "../../lib/eventUtils";
import type { EventItem } from "../../lib/types";

export function TrayPopup() {
  const { events, selfId, conflicts } = useEventStore();
  const [busyHint, setBusyHint] = useState("");
  useEffect(() => {
    if (!busyHint) return;
    const timer = window.setTimeout(() => setBusyHint(""), 2600);
    return () => clearTimeout(timer);
  }, [busyHint]);
  const [showQuickCreate, setShowQuickCreate] = useState(false);
  const [baseDate, setBaseDate] = useState(new Date());
  // C04：区分"跟随今天"与手动浏览。手动翻日后不再自动校准；
  // 点"今天"或窗口重新获得焦点/跨过午夜时回到跟随。
  const followToday = useRef(true);
  useEffect(() => {
    const calibrate = () => {
      if (!followToday.current || showQuickCreate) return;
      const now = new Date();
      setBaseDate((prev) => (isSameDay(prev, now) ? prev : now));
    };
    window.addEventListener("focus", calibrate);
    document.addEventListener("visibilitychange", calibrate);
    calibrate();
    const timer = setInterval(calibrate, 60_000);
    return () => {
      window.removeEventListener("focus", calibrate);
      document.removeEventListener("visibilitychange", calibrate);
      clearInterval(timer);
    };
  }, [showQuickCreate]);
  const goDay = (delta: number) => {
    followToday.current = false;
    setBaseDate((prev) => addDays(prev, delta));
  };
  const [settings, setSettings] = useState<"profile" | "sync" | null>(null);
  const [showConflicts, setShowConflicts] = useState(false);
  const [editorTarget, setEditorTarget] = useState<EditorTarget | null>(null);
  // 同步与跨窗数据刷新由 eventStore.setupFocusSync 统一调度。
  const openMain = async () => {
    if (await showMainWindow()) await hideTrayPopup();
    else if (!showQuickCreate) window.location.hash = "#/main";
  };

  /**
   * 收起小窗。真机走 Tauri 的 hide；纯浏览器 dev 没有原生窗口可藏，
   * 就沿用页脚“日历”按钮的既有回退约定退回 #/main，避免点击无反应成死按钮。
   */
  const hidePopup = async () => {
    const ok = await hideTrayPopup();
    if (!ok && !showQuickCreate) window.location.hash = "#/main";
  };

  // Esc 收起小窗。必须避开浮层：设置 / 编辑器 / 快速新建各自用 useDialog 消费 Esc，
  // 这里若不加守卫，关掉设置的同一次按键会把整个小窗一起藏掉。
  const overlayOpenRef = useRef(false);
  overlayOpenRef.current = showQuickCreate || settings !== null || showConflicts || editorTarget !== null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (contextMenuIsOpen() || overlayOpenRef.current) return;
      void hidePopup();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const clickTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(clickTimer.current), []);
  const openEdit = (ev: EventItem) => {
    if (isOtherBusy(ev, selfId)) { setBusyHint(`${ev.owner_display_name || "同事"}在此时段忙碌，详情已隐藏`); return; }
    setEditorTarget({ mode: "edit", event: ev });
  };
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
        return !e.deleted && (e.owner_id === selfId || e.visibility !== "private") && overlapsRange(e, startOfDay(day), startOfDay(addDays(day, 1)));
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
    <main className="tray-shell" onDoubleClick={e => {
      if (overlayOpenRef.current || contextMenuIsOpen() ||
          (e.target as Element).closest("button, input, select, textarea, a, [role=dialog], [role=menu]")) return;
      clearTimeout(clickTimer.current);
      void openMain();
    }}>
      <header className="tray-head glass">
        <div className="tray-date" title="双击打开完整日历，拖动移动窗口"
          onMouseDown={e => { dragStart.current = e.button === 0 ? { x: e.clientX, y: e.clientY } : null; }}
          onMouseUp={() => { dragStart.current = null; }}
          onMouseMove={e => {
            const start = dragStart.current;
            if (!start || e.buttons !== 1 || !("__TAURI_INTERNALS__" in window)) return;
            if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 4) return;
            dragStart.current = null;
            void import("@tauri-apps/api/window").then(m => m.getCurrentWindow().startDragging())
              .catch(error => console.warn("无法移动小窗", error));
          }}>
          <b>{format(baseDate, "M月d日")}</b>
          <span>{format(baseDate, "EEE", { locale: zhCN })}</span>
        </div>
        <button className="today-action" onClick={() => { followToday.current = true; setBaseDate(new Date()); }}>今天</button>
        <button className="icon-action" aria-label="前一天" onClick={() => goDay(-1)}><ChevronLeft size={17} /></button>
        <button className="icon-action" aria-label="后一天" onClick={() => goDay(1)}><ChevronRight size={17} /></button>
        <button className="icon-action tray-add" aria-label="快速新建日程" aria-expanded={showQuickCreate}
          onClick={() => setShowQuickCreate(true)}><Plus size={17} /></button>
        <button className="icon-action" aria-label="隐藏小窗" title="隐藏小窗（点托盘图标可再次打开）" onClick={() => void hidePopup()}><X size={16} /></button>
      </header>
      <SyncAlert />
      <UpdateNotice />
      {busyHint && <div className="calendar-hint break-all" role="status">{busyHint}</div>}
      <div className="tray-list">
        {showQuickCreate && <QuickCreate date={baseDate}
          onDateChange={date => { followToday.current = false; setBaseDate(date); }}
          onClose={() => setShowQuickCreate(false)} />}
        {days.map((day) => {
          const dayEvents = getEventsForDay(day);
          return (
            <div key={day.toISOString()}>
              <div className="tray-section" data-today={isSameDay(day, new Date())}>
                {isSameDay(day, new Date()) ? "今天" : format(day, "M月d日 EEE", {locale: zhCN})}
                {dayEvents.length > 0 && <span>{dayEvents.length} 项</span>}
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
                    onEdit={(item, clicks) => {
                      clearTimeout(clickTimer.current);
                      if (!clicks) openEdit(item);
                      else if (clicks === 1) clickTimer.current = window.setTimeout(() => {
                        if (!overlayOpenRef.current && !contextMenuIsOpen()) openEdit(item);
                      }, 350);
                    }}
                    onMenu={openMenuFor}
                  />
                ))
              )}
            </div>
          );
        })}
      </div>

      <footer className="tray-foot glass">
        <SyncStatus compact onOpen={conflict => conflict ? setShowConflicts(true) : setSettings("sync")} />
        <button className="open-calendar" onClick={() => void openMain()}><Calendar size={15} />完整日历</button>
        <button className="icon-action" aria-label="设置" onClick={() => setSettings("profile")}><SettingsIcon size={16} /></button>
      </footer>

      {settings && <Settings initialSection={settings} onClose={() => setSettings(null)} />}
      {showConflicts && conflicts.length > 0 && <ConflictDialog onClose={() => setShowConflicts(false)} />}

      {/* 事件编辑器：点击 / 右键 → 编辑，可直接修改标题与时间 */}
      {editorTarget && (
        <EventEditor target={editorTarget} onClose={() => setEditorTarget(null)} />
      )}

      {/* 托盘窗口自己的右键菜单，屏蔽 WebView2 默认浏览器菜单 */}
      <ContextMenuLayer
        defaultEntries={() => [
          item("quick_create", "快速新建事件", () => setShowQuickCreate(true)),
          item("open_main", "打开完整日历", () => {
            void openMain();
          }),
          sep(),
          item("settings", "设置…", () => setSettings("profile")),
        ]}
      />
    </main>
  );
}
