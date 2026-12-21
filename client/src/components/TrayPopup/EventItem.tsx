import type { MouseEvent } from "react";
import type { EventItem as EventItemType } from "../../lib/types";
import { useEventStore } from "../../stores/eventStore";
import { isOtherBusy } from "../../lib/eventUtils";
import { parseISO, format } from "date-fns";
import { Lock } from "lucide-react";

import { eventColor } from "../../lib/eventColors";

export function EventItem({
  event,
  isToday,
  onEdit,
  onMenu,
}: {
  event: EventItemType;
  isToday: boolean;
  onEdit?: (event: EventItemType, clicks?: number) => void;
  onMenu?: (event: EventItemType, e: MouseEvent) => void;
}) {
  const selfId = useEventStore((s) => s.selfId);
  const start = parseISO(event.start_time);
  const end = parseISO(event.end_time);
  const color = event.color || "blue";
  const barColor = eventColor(color);

  // 只有“别人的 busy 事件”才隐去标题；自己的始终显示真实标题。
  const isBusy = isOtherBusy(event, selfId);
  // 别人的私有事件不展示；自己的私有事件照常展示（带锁标记）。
  const isOwn = event.owner_id === selfId;
  const isOthersPrivate = event.visibility === "private" && !isOwn;

  if (isOthersPrivate) return null;

  const isOwnPrivate = event.visibility === "private" && isOwn;

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`事件 ${isBusy ? "忙碌" : event.title}${event.owner_display_name ? " · " + event.owner_display_name : ""}`}
      className="tray-event flex items-center gap-2 px-2 py-2 rounded-lg pressable"
      style={{ background: isBusy ? "var(--bg-tertiary)" : undefined }}
      onClick={e => e.detail ? onEdit?.(event, e.detail) : onEdit?.(event)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onEdit?.(event);
        }
      }}
      onContextMenu={(e) => {
        if (!onMenu) return;
        e.preventDefault();
        e.stopPropagation();
        onMenu(event, e);
      }}
    >
      {/* Color bar */}
      <div
        className="event-bar h-6"
        style={{ background: event.owner_color ? eventColor(event.owner_color) : isBusy ? "var(--text-tertiary)" : barColor }}
      />

      {/* Time */}
      <div className="flex flex-col min-w-[64px]">
        <span
          className="text-xs font-medium"
          style={{ color: isBusy ? "var(--text-tertiary)" : "var(--text-primary)" }}
        >
          {event.all_day ? "全天" : format(start, "HH:mm")}
        </span>
        <span className="text-xs" style={{ color: "var(--text-tertiary)" }}>
          {event.all_day ? "" : format(start, "M/d") !== format(end, "M/d") ? format(end, "M/d HH:mm") : format(end, "HH:mm")}
        </span>
      </div>

      {/* Title */}
      <div className="flex-1 min-w-0">
        <span
          className="text-sm truncate block"
          style={{
            color: isBusy ? "var(--text-tertiary)" : "var(--text-primary)",
            fontWeight: isToday ? 500 : 400,
          }}
        >
          {isBusy ? "忙碌" : event.title}
          {isOwnPrivate && (
            <Lock size={10} className="inline ml-1" style={{ color: "var(--text-tertiary)" }} />
          )}
        </span>
        {(event.owner_display_name || (event.location && !isBusy)) && (
          <div className="text-xs flex gap-1" style={{ color: "var(--text-tertiary)" }}>
            {event.owner_display_name && <span className="truncate" title={event.owner_display_name}>{event.owner_display_name}</span>}
            {event.location && !isBusy && <>
              {event.owner_display_name && <span aria-hidden>·</span>}
              <span className="truncate">{event.location}</span>
            </>}
          </div>
        )}
      </div>
    </div>
  );
}
