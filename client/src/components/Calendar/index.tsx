import { colorForeground } from "../ColorSwatch";
import { useEffect, useRef, useState } from "react";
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
import { Plus, Settings as SettingsIcon, Users } from "lucide-react";

const COLOR_MAP: Record<string, string> = {
  blue: "#4F46E5",
  green: "#10B981",
  orange: "#F59E0B",
  purple: "#8B5CF6",
  red: "var(--danger)",
  pink: "#EC4899",
};

/** 把 store 事件转换成 FullCalendar 需要的结构（含他人 busy 的脱敏显示） */
export function toCalendarEvent(e: EventItem, selfId: string, conflicted = false) {
  const masked = isOtherBusy(e, selfId);
  const background = masked ? "#8E8E93" : COLOR_MAP[e.color ?? "blue"] ?? "#4F46E5";
  const title = masked ? "忙碌" : e.title;
  return {
    id: e.id,
    title: e.owner_display_name ? `${title} · ${e.owner_display_name}` : title,
    start: e.start_time,
    end: e.end_time,
    allDay: e.all_day,
    backgroundColor: background,
    borderColor: conflicted ? "#F97316" : background,
    textColor: colorForeground(background),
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
  const { events, syncStatus, syncError, pendingCount, conflicts, currentUser, selfId } = useEventStore();
  const calendarRef = useRef<any>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showConflicts, setShowConflicts] = useState(false);
  const [editorTarget, setEditorTarget] = useState<EditorTarget | null>(null);
  // US-003：点击他人「忙碌」色块时给出的轻量提示（数秒后自动消失）。
  const [busyHint, setBusyHint] = useState(false);

  // "合并"操作：关闭冲突对话框后打开编辑器，用户改完按"保留我的"重推。
  useEffect(() => {
    const onMerge = (e: Event) => {
      const id = (e as CustomEvent).detail as string;
      const ev = eventsRef.current.find((x) => x.id === id);
      if (ev) setEditorTarget({ mode: "edit", event: ev });
    };
    window.addEventListener("mincal:resolve-merge", onMerge);
    return () => window.removeEventListener("mincal:resolve-merge", onMerge);
  }, []);

  // 用 ref 保存最新事件，让日历回调（dateClick / eventClick）里始终读到最新数据，
  // 避免闭包里拿到旧的 events 数组导致“点了没反应 / 改不到东西”。
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const conflictIds = new Set(conflicts.map((c) => c.id));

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
        all_day: allDay,
      },
    });
  };

  const openEdit = (ev: EventItem) => setEditorTarget({ mode: "edit", event: ev });
  const deleteEvent = (ev: EventItem) => openEdit(ev);

  /** 取 FullCalendar 实例（React ref → getApi()） */
  const fc = (): any => {
    const host: any = calendarRef.current;
    if (!host) return null;
    return typeof host.getApi === "function" ? host.getApi() : host;
  };


  return (
    <div className="w-screen h-screen flex flex-col" style={{ background: "var(--bg-primary)" }}>
      {/* Top Bar */}
      <div
        className="flex items-center justify-between px-4 h-11 shrink-0 border-b"
        style={{ background: "var(--bg-secondary)", borderColor: "var(--border)" }}
      >
        <span className="text-sm font-medium" style={{ color: "var(--text-secondary)" }}>日历</span>
        <div className="flex items-center gap-3">
          <div
            className="flex items-center gap-1.5 px-2 py-1 rounded-full text-xs"
            style={{ background: "var(--bg-tertiary)" }}
          >
            <button
              className="flex items-center gap-1.5 pressable"
              aria-label={syncStatus === "conflict" ? "查看同步冲突" : "同步状态"}
              onClick={() => syncStatus === "conflict" && setShowConflicts(true)}
            >
              <div
                className="w-1.5 h-1.5 rounded-full"
                style={{
                  background:
                    syncStatus === "local"
                      ? "#8E8E93"
                      : syncStatus === "synced"
                      ? "#10B981"
                      : syncStatus === "syncing"
                      ? "#F59E0B"
                      : syncStatus === "conflict"
                      ? "#F97316"
                      : "var(--danger)",
                }}
              />
              <span style={{ color: "var(--text-tertiary)" }}>
                {syncStatus === "local"
                  ? "本地"
                  : syncStatus === "synced"
                  ? "已同步"
                  : syncStatus === "syncing"
                  ? "同步中"
                  : syncStatus === "conflict" ? "有冲突"
                  : syncStatus === "error" ? "同步失败" : "离线"}
              </span>
            </button>
          </div>
          <button
            className="p-1.5 rounded-lg pressable"
            style={{ color: "var(--text-secondary)" }}
            aria-label="新建事件"
            title="新建事件"
            onClick={() => openCreate()}
          >
            <Plus size={18} />
          </button>
          <button
            className="p-1.5 rounded-lg pressable"
            style={{ color: "var(--text-secondary)" }}
            onClick={() => setShowSettings(true)}
            aria-label="账号与同步设置"
            title={currentUser ? `已登录：${currentUser.display_name}` : "未连接同步服务器"}
          >
            <Users size={18} />
          </button>
          <button
            className="p-1.5 rounded-lg pressable"
            style={{ color: "var(--text-secondary)" }}
            aria-label="设置"
            onClick={() => setShowSettings(true)}
          >
            <SettingsIcon size={18} />
          </button>
        </div>
      </div>

      {syncError && <div role="alert" className="px-3 py-2 text-xs" style={{ color: "var(--warning)", background: "var(--bg-tertiary)" }}>
        {syncError} {pendingCount > 0 && `（${pendingCount} 项待上传）`}
        <button className="ml-2 underline" onClick={() => void useEventStore.getState().syncNow()}>重试</button>
      </div>}
      {syncStatus === "conflict" && <div role="alert" className="px-3 py-2 text-xs flex items-center" style={{ color: "var(--warning)", background: "var(--warning-soft)" }}>
        有 {conflicts.length} 个日程与服务器版本冲突
        <button className="ml-2 underline" onClick={() => setShowConflicts(true)}>查看冲突</button>
      </div>}
      {/* US-003：点击他人「忙碌」事件时的只读提示 */}
      {busyHint && (
        <div role="status" className="px-3 py-2 text-xs" style={{ color: "var(--text-secondary)", background: "var(--bg-tertiary)" }}>
          他人的日程已隐藏详情，仅显示忙碌状态
        </div>
      )}
      {/* Calendar */}
      <div className="flex-1 min-h-0 p-3">
        <div
          id="calendar-root"
          className="h-full rounded-xl p-3 overflow-hidden"
          style={{
            background: "var(--bg-secondary)",
            border: "1px solid var(--border)",
            ["--fc-border-color" as string]: "var(--border)",
            ["--fc-today-bg-color" as string]: "var(--accent-soft)",
            ["--fc-page-bg-color" as string]: "var(--bg-secondary)",
          }}
        >
          <FullCalendarView
            ref={calendarRef}
            events={events.filter((e) => !e.deleted && (e.owner_id === selfId || e.visibility !== "private")).map((e) => toCalendarEvent(e, selfId, conflictIds.has(e.id)))}
            plugins={[dayGrid, timeGrid, interaction]}
            initialView="timeGridWeek"
            locale={zhLocale}
            height="100%"
            headerToolbar={{
              left: "prev,next today",
              center: "title",
              right: "dayGridMonth,timeGridWeek,timeGridDay",
            }}
            slotMinTime="00:00:00"
            scrollTime="08:00:00"
            slotMaxTime="24:00:00"
            nowIndicator={true}
            weekNumbers={false}
            firstDay={1}
            dayMaxEvents={3}
            moreLinkText="更多"
            slotDuration="00:30:00"
            snapDuration="00:15:00"
            eventMinHeight={18}
            displayEventTime={true}
            displayEventEnd={true}
            // 点击空白格 → 直接弹出“新建事件”，不再静默创建“新事件”
            dateClick={(info: any) => openCreate(info.date, info.allDay)}
            // 拖动改期 / 拖拽改时长 → 走 localUpdate 路径（本地生效 + 进同步队列）。
            // 统一经 calendarDropPatch 转换：空结束不沿用旧值、转全天按自然日、逆序区间拒绝并还原。
            eventDrop={(info: any) => {
              const ev = findByFcId(info.event.id);
              if (!ev) return;
              // US-003：他人 busy 事件不可移动，直接还原。
              if (isOtherBusy(ev, selfId)) { info.revert(); return; }
              const patch = calendarDropPatch(info, ev);
              if (!patch) { info.revert(); return; }
              void useEventStore.getState().localUpdate(ev.id, patch).catch(() => info.revert());
            }}
            eventResize={(info: any) => {
              const ev = findByFcId(info.event.id);
              if (!ev) return;
              // US-003：他人 busy 事件不可调整时长，直接还原。
              if (isOtherBusy(ev, selfId)) { info.revert(); return; }
              const patch = calendarDropPatch(info, ev);
              if (!patch) { info.revert(); return; }
              void useEventStore.getState().localUpdate(ev.id, patch).catch(() => info.revert());
            }}
            eventClick={(info: any) => {
              const ev = findByFcId(info.event.id);
              if (!ev) return;
              // US-003：他人 busy 事件不打开编辑器，只给出提示。
              if (isOtherBusy(ev, selfId)) {
                setBusyHint(true);
                window.setTimeout(() => setBusyHint(false), 2500);
                return;
              }
              openEdit(ev);
            }}
            // 右键日程 → 自定义菜单（编辑 / 删除），阻止浏览器默认菜单。
            // FullCalendar 6 免费版没有 eventContextMenu 选项，改为在元素挂载时
            // 直接绑定 contextmenu 监听。
            eventDidMount={(info: any) => {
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
      </div>

      {/* Event Editor（新建 / 编辑） */}
      {editorTarget && (
        <EventEditor target={editorTarget} onClose={() => setEditorTarget(null)} />
      )}

      {/* Settings overlay */}
      {showSettings && <Settings onClose={() => setShowSettings(false)} />}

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
          item("settings", "设置…", () => setShowSettings(true)),
        ]}
      />
    </div>
  );
}

