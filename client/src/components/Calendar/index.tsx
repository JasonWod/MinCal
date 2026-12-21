import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import FullCalendarView from "@fullcalendar/react";
import dayGrid from "@fullcalendar/daygrid";
import timeGrid from "@fullcalendar/timegrid";
import interaction from "@fullcalendar/interaction";
import zhLocale from "@fullcalendar/core/locales/zh-cn";
import { useEventStore } from "../../stores/eventStore";
import { EventEditor, type EditorTarget } from "./EventEditor";
import { Settings } from "../Settings";
import { ConflictDialog } from "../ConflictDialog";
import { ContextMenuLayer } from "../ContextMenu";
import { showContextMenu, eventMenuEntries, item, sep } from "../../stores/menuStore";
import { isOtherBusy, isOwnerOf, nextHalfHour, calendarDropPatch } from "../../lib/eventUtils";
import type { EventItem } from "../../lib/types";
import { ChevronLeft, ChevronRight, Plus, Settings as SettingsIcon } from "lucide-react";
import { eventColor, eventColorKey } from "../../lib/eventColors";
import { SyncStatus, SyncAlert } from "../SyncStatus";
import { UpdateNotice } from "../DesktopUpdate";
import type { EventApi } from "@fullcalendar/core";

const views = [["dayGridMonth", "月"], ["timeGridWeek", "周"], ["timeGridDay", "日"]] as const;
const plugins = [dayGrid, timeGrid, interaction];
const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
type TimeChange = { event: EventApi; oldEvent?: EventApi; revert(): void };

/** 把 store 事件转换成 FullCalendar 需要的结构（含他人 busy 的脱敏显示） */
export function toCalendarEvent(e: EventItem, selfId: string, conflicted = false) {
  const masked = isOtherBusy(e, selfId);
  const background = e.owner_color ? eventColor(e.owner_color) : masked ? "#8E8E93" : eventColor(e.color);
  const title = masked ? "忙碌" : e.title;
  return {
    id: e.id,
    title: e.owner_display_name ? `${title} · ${e.owner_display_name}` : title,
    extendedProps: { summary: title, ownerName: e.owner_display_name,
      category: !masked && e.color && eventColor(e.color) !== background ? eventColor(e.color) : undefined },
    start: e.start_time,
    end: e.end_time,
    allDay: e.all_day,
    backgroundColor: background,
    borderColor: background,
    classNames: [
      ...(conflicted ? ["mincal-conflict"] : []),
      // US-003：他人 busy 事件走斜纹/半透明的只读样式。
      ...(masked ? ["mincal-busy"] : []),
    ],
    // 仅创建者可拖动/改时长；他人事件（含脱敏 busy）只读。
    editable: isOwnerOf(e, selfId),
    startEditable: isOwnerOf(e, selfId),
    durationEditable: isOwnerOf(e, selfId),
    // 脱敏事件用块状样式，配合斜纹背景呈现「忙碌」色块。
    ...(masked ? { display: "block" as const } : {}),
  };
}

export function FullCalendar() {
  const { events, syncStatus, conflicts, selfId } = useEventStore();
  const calendarRef = useRef<FullCalendarView>(null);
  const [settings, setSettings] = useState<"profile" | "sync" | null>(null);
  const [showConflicts, setShowConflicts] = useState(false);
  const [editorTarget, setEditorTarget] = useState<EditorTarget | null>(null);
  const [hint, setHint] = useState("");
  const [view, setView] = useState("timeGridWeek");
  const [title, setTitle] = useState("");
  useEffect(() => {
    if (!hint) return;
    const id = window.setTimeout(() => setHint(""), 3200);
    return () => window.clearTimeout(id);
  }, [hint]);

  // 用 ref 保存最新事件，让日历回调（dateClick / eventClick）里始终读到最新数据，
  // 避免闭包里拿到旧的 events 数组导致“点了没反应 / 改不到东西”。
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const calendarEvents = useMemo(() => {
    const conflictIds = new Set(conflicts.map(c => c.id));
    return events.filter(e => !e.deleted && (e.owner_id === selfId || e.visibility !== "private"))
      .map(e => toCalendarEvent(e, selfId, conflictIds.has(e.id)));
  }, [events, selfId, conflicts]);

  const findByFcId = (id: string): EventItem | undefined =>
    eventsRef.current.find((e) => e.id === id);

  const openCreate = (start?: Date, allDay = false) => {
    const s = start ?? nextHalfHour();
    const end = new Date(s.getTime() + 30 * 60 * 1000);
    setEditorTarget({
      mode: "create",
      draft: {
        start_time: s.toISOString(),
        end_time: end.toISOString(),
        visibility: "busy",
        color: eventColorKey(useEventStore.getState().localUser.color),
        all_day: allDay,
      },
    });
  };

  const openEdit = (ev: EventItem) => {
    if (isOtherBusy(ev, selfId)) { setHint(`${ev.owner_display_name || "同事"}在此时段忙碌，详情已隐藏`); return; }
    setEditorTarget({ mode: "edit", event: ev });
  };
  const deleteEvent = (ev: EventItem) => openEdit(ev);

  const fc = () => calendarRef.current?.getApi();
  const changeTime = (info: TimeChange) => {
    const ev = findByFcId(info.event.id);
    const previous = info.oldEvent;
    if (!ev || !isOwnerOf(ev, selfId) || (previous && (
      previous.start?.getTime() !== Date.parse(ev.start_time) ||
      (previous.end && previous.end.getTime() !== Date.parse(ev.end_time)) ||
      previous.allDay !== ev.all_day
    ))) {
      info.revert();
      setHint("日程已变化或不可编辑，请重新查看");
      return;
    }
    const patch = calendarDropPatch(info, ev);
    if (!patch) { info.revert(); setHint("时间范围无效，已恢复原时段"); return; }
    void useEventStore.getState().localUpdate(ev.id, patch, ev).catch(() => {
      info.revert();
      setHint("改期未保存，请检查最新日程后重试");
    });
  };

  return (
    <main className="calendar-shell">
      <header className="cal-toolbar glass">
        <div className="cal-date">
          <button className="today-action" onClick={() => fc()?.today()}>今天</button>
          <button className="icon-action" aria-label="上一段时间" title="上一段时间" onClick={() => fc()?.prev()}><ChevronLeft size={18} /></button>
          <button className="icon-action" aria-label="下一段时间" title="下一段时间" onClick={() => fc()?.next()}><ChevronRight size={18} /></button>
          <h1 aria-live="polite">{title}</h1>
        </div>
        <nav aria-label="日历视图" className="view-switch" data-view={view}>
          {views.map(([key, label]) => <button key={key} aria-pressed={view === key}
            onClick={() => fc()?.changeView(key)}>{label}</button>)}
        </nav>
        <div className="cal-actions">
          <SyncStatus onOpen={conflict => conflict ? setShowConflicts(true) : setSettings("sync")} />
          <button className="primary-action pressable" aria-label="新建事件" onClick={() => openCreate()}>
            <Plus size={17} />新建
          </button>
          <button className="icon-action" aria-label="设置" title="设置" onClick={() => setSettings("profile")}><SettingsIcon size={18} /></button>
        </div>
      </header>
      <SyncAlert />
      <UpdateNotice automatic />
      {hint && <div className="calendar-hint" role="status">{hint}</div>}
      <div id="calendar-root">
          <FullCalendarView
            ref={calendarRef}
            events={calendarEvents}
            plugins={plugins}
            initialView="timeGridWeek"
            locale={zhLocale}
            height="100%"
            headerToolbar={false}
            datesSet={({ view }) => { setTitle(view.title); setView(view.type); }}
            dayHeaderContent={({ date, view }) => (
              <span className="day-heading">
                周{weekdays[date.getDay()]}
                {view.type !== "dayGridMonth" && <b>{date.getDate()}</b>}
              </span>
            )}
            dayCellContent={({ date, view, dayNumberText }) => view.type === "dayGridMonth" ? String(date.getDate()) : dayNumberText}
            slotLabelFormat={{ hour: "2-digit", minute: "2-digit", hour12: false }}
            eventTimeFormat={{ hour: "2-digit", minute: "2-digit", hour12: false }}
            slotEventOverlap={false}
            eventDisplay="block"
            eventContent={({ event, timeText }) => (
              <div className="event-surface" title={event.title}
                style={{ "--event-ink": event.backgroundColor } as CSSProperties}>
                {timeText && <span title={timeText}>{timeText}</span>}
                <div className="event-caption">
                  {event.extendedProps.category && <i className="event-category" style={{ background: event.extendedProps.category }} />}
                  <strong>{event.extendedProps.summary}</strong>
                  {event.extendedProps.ownerName && <small>{event.extendedProps.ownerName}</small>}
                </div>
              </div>
            )}
            slotMinTime="00:00:00"
            scrollTime="08:00:00"
            slotMaxTime="24:00:00"
            nowIndicator={true}
            weekNumbers={false}
            firstDay={1}
            dayMaxEvents={3}
            moreLinkText={count => `还有 ${count} 项`}
            slotDuration="00:30:00"
            snapDuration="00:15:00"
            eventMinHeight={18}
            displayEventTime={true}
            displayEventEnd={true}
            eventShortHeight={37}
            // 点击空白格 → 直接弹出“新建事件”，不再静默创建“新事件”
            dateClick={(info) => openCreate(info.date, info.allDay)}
            eventDrop={changeTime}
            eventResize={changeTime}
            eventClick={info => {
              const event = findByFcId(info.event.id);
              if (event) openEdit(event);
            }}
            eventDidMount={(info) => {
              info.el.addEventListener("contextmenu", (e: MouseEvent) => {
                e.preventDefault();
                e.stopPropagation();
                const ev = findByFcId(info.event.id);
                if (!ev) return;
                showContextMenu(
                  eventMenuEntries(ev, { onEdit: openEdit, onDelete: deleteEvent }),
                  e.clientX,
                  e.clientY
                );
              });
            }}
          />
      </div>

      {/* Event Editor（新建 / 编辑） */}
      {editorTarget && (
        <EventEditor target={editorTarget} onClose={() => setEditorTarget(null)} />
      )}

      {/* Settings overlay */}
      {settings && <Settings initialSection={settings} onClose={() => setSettings(null)} />}

      {/* 冲突解决对话框 */}
      {showConflicts && conflicts.length > 0 && (
        <ConflictDialog onClose={() => setShowConflicts(false)} />
      )}

      {/* 主窗口自定义右键菜单，屏蔽 WebView2 默认浏览器菜单 */}
      <ContextMenuLayer
        defaultEntries={() => [
          item("create", "新建事件…", () => openCreate(), { shortcut: "点击空白" }),
          item(
            "today",
            "回到今天",
            () => fc()?.today()
          ),
          sep(),
          item(
            "sync",
            syncStatus === "local" ? "未启用同步（单机模式）" : syncStatus === "conflict" ? "查看同步冲突" : "立即重新同步",
            () => {
              if (syncStatus === "conflict") setShowConflicts(true);
              else if (syncStatus !== "local") void useEventStore.getState().syncNow();
            },
            { disabled: syncStatus === "local" }
          ),
          item("settings", "设置…", () => setSettings("profile")),
        ]}
      />
    </main>
  );
}

