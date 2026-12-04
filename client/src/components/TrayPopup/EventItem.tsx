import type { MouseEvent } from "react";
import type { EventItem as EventItemType } from "../../lib/types";
import { useEventStore } from "../../stores/eventStore";
import { isOtherBusy } from "../../lib/eventUtils";
import { resolveOwner, eventDisplayColor, type OwnerContext } from "../../lib/identity";
import { parseISO, format } from "date-fns";
import { Lock } from "lucide-react";

export function EventItem({
  event,
  isToday,
  onEdit,
  onMenu,
}: {
  event: EventItemType;
  isToday: boolean;
  onEdit?: (event: EventItemType) => void;
  onMenu?: (event: EventItemType, e: MouseEvent) => void;
}) {
  const selfId = useEventStore((s) => s.selfId);
  const users = useEventStore((s) => s.users);
  const localUser = useEventStore((s) => s.localUser);

  const ctx: OwnerContext = { users, selfId, localUser };
  const owner = resolveOwner(event, ctx);
  const barColor = eventDisplayColor(event, ctx);

  const start = parseISO(event.start_time);
  const end = parseISO(event.end_time);

  // 只有“别人的 busy 事件”才涂灰并隐去标题；自己的始终显示真实标题。
  const isBusy = isOtherBusy(event, selfId);
  // 别人的私有事件不展示；自己的私有事件照常展示（带锁标记）。
  const isOwn = owner.isSelf;
  const isOthersPrivate = event.visibility === "private" && !isOwn;

  if (isOthersPrivate) return null;

  const isOwnPrivate = event.visibility === "private" && isOwn;

  // aria-label 同时满足两点：他人 busy 事件隐去真实标题（沿用远程的脱敏要求），
  // 但仍读出归属，让读屏用户也知道“这是谁在忙”。
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`事件 ${isBusy ? "忙碌" : event.title}，所属 ${owner.name}`}
      className="flex items-center gap-2 px-2 py-2 rounded-lg card-hover pressable"
      style={
        {
          // 交给 .card-hover 处理悬停（inline background 会压过 :hover 规则）
          "--base-bg": isBusy ? "var(--bg-tertiary)" : "transparent",
        } as React.CSSProperties
      }
      onClick={() => onEdit?.(event)}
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
      {/* Color bar —— 跟“人”走，而不是跟事件类型走 */}
      <div className="event-bar h-6" style={{ background: barColor }} />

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

      {/* 归属标签：解决“别人看不出这条日程是谁的” */}
      <span
        data-testid="event-owner"
        className="text-[10px] leading-none px-1.5 py-1 rounded-full truncate max-w-[84px] shrink-0"
        style={{ background: owner.color, color: owner.fg, fontWeight: 600 }}
      >
        {owner.isSelf ? "我" : owner.name}
      </span>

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
        {/* 归属名字由上方“身份徽章”统一承载，这里不再重复渲染
            event.owner_display_name，否则同一行会出现两个成员名。 */}
        {event.location && !isBusy && (
          <span className="text-xs truncate block" style={{ color: "var(--text-tertiary)" }}>
            {event.location}
          </span>
        )}
      </div>
    </div>
  );
}
