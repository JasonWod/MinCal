import { useRef, useState } from "react";
import FullCalendarView from "@fullcalendar/react";
import dayGrid from "@fullcalendar/daygrid";
import timeGrid from "@fullcalendar/timegrid";
import interaction from "@fullcalendar/interaction";
import zhLocale from "@fullcalendar/core/locales/zh-cn";
import { useEventStore } from "../../stores/eventStore";
import { EventEditor, type EditorTarget } from "./EventEditor";
import { Settings } from "../Settings";
import { TeamPanel } from "../TeamPanel";
import { ContextMenuLayer } from "../ContextMenu";
import { showContextMenu, eventMenuEntries, item, sep } from "../../stores/menuStore";
import { isOtherBusy, nextHalfHour } from "../../lib/eventUtils";
import {
  resolveOwner,
  eventDisplayColor,
  contrastText,
  type OwnerContext,
} from "../../lib/identity";
import type { EventItem } from "../../lib/types";
import { Plus, Settings as SettingsIcon, Users } from "lucide-react";

/**
 * 把 store 事件转换成 FullCalendar 需要的结构。
 *
 * 归属可见性（本地 identity 体系 + 远程可信署名融合）：
 *  - 颜色跟“人”走：默认用所有者身份色，事件自带 color 仅作所有者显式覆盖
 *  - 他人的事件标题冠上名字，让“这是谁的”在紧凑网格里一眼可读
 *  - 他人 busy 事件仍脱敏成“忙碌”，但**照样冠名 + 用其身份色**，
 *    否则团队里只能看到一片灰色，不知道是谁在忙
 *  - 名字优先取全员目录；目录未就绪时退回服务端下发的 owner_display_name
 */
export function toCalendarEvent(e: EventItem, ctx: OwnerContext) {
  const masked = isOtherBusy(e, ctx.selfId);
  const owner = resolveOwner(e, ctx);
  const color = eventDisplayColor(e, ctx);
  const label = masked ? "忙碌" : e.title;
  const title = owner.isSelf ? label : `${owner.name} · ${label}`;

  return {
    id: e.id,
    title,
    start: e.start_time,
    end: e.end_time,
    allDay: e.all_day,
    backgroundColor: color,
    borderColor: color,
    textColor: contrastText(color),
    // 拖动改期仍未实现持久化（沿用 v0.1.6 的决定），改时间请走编辑器；
    // 这里不能因为“是自己的事件”就打开 editable，否则拖动会静默丢失。
    editable: false,
    ownerName: owner.name,
    ownerColor: owner.color,
    isSelf: owner.isSelf,
  };
}

export function FullCalendar() {
  const {
    events,
    syncStatus,
    syncError,
    pendingCount,
    currentUser,
    selfId,
    users,
    localUser,
  } = useEventStore();
  const ownerCtx: OwnerContext = { users, selfId, localUser };
  const calendarRef = useRef<any>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showTeam, setShowTeam] = useState(false);
  const [editorTarget, setEditorTarget] = useState<EditorTarget | null>(null);

  // 用 ref 保存最新事件，让日历回调（dateClick / eventClick）里始终读到最新数据，
  // 避免闭包里拿到旧的 events 数组导致“点了没反应 / 改不到东西”。
  const eventsRef = useRef(events);
  eventsRef.current = events;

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

  // 事件不再用 useEffect 命令式 removeAllEvents/addEvent：
  // 改为下方 <FullCalendarView events={...} /> 声明式绑定（远程 v0.1.7 架构），
  // React 重渲染即自动同步，避免手动增删与视图区间不同步的问题。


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
                : syncStatus === "error" ? "同步失败" : "离线"}
            </span>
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
            aria-label="团队"
            title={currentUser ? `团队身份色：${currentUser.display_name}` : "未连接同步服务器"}
            onClick={() => setShowTeam(true)}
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
            events={events
              .filter((e) => !e.deleted && (e.owner_id === selfId || e.visibility !== "private"))
              .map((e) => toCalendarEvent(e, ownerCtx))}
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
            eventClick={(info: any) => {
              const ev = findByFcId(info.event.id);
              if (ev) openEdit(ev);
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

      {/* 团队身份色图例 */}
      {showTeam && <TeamPanel onClose={() => setShowTeam(false)} />}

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
            syncStatus === "local" ? "未启用同步（单机模式）" : "立即重新同步",
            () => {
              if (syncStatus !== "local") void useEventStore.getState().syncNow();
            },
            { disabled: syncStatus === "local" }
          ),
          item("settings", "设置…", () => setShowSettings(true)),
        ]}
      />
    </div>
  );
}

