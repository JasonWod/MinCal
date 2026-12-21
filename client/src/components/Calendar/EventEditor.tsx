import { ColorSwatch, colorForeground } from "../ColorSwatch";
import { EVENT_COLORS as COLORS, eventColorKey, eventColor } from "../../lib/eventColors";
import { useEffect, useRef, useState } from "react";
import type { EventItem } from "../../lib/types";
import { getServer } from "../../lib/api";
import { sameEvent } from "../../sync/changes";
import { useEventStore } from "../../stores/eventStore";
import {
  isOwnerOf,
  toLocalInput,
  fromLocalInput,
  validateRange,
  nextHalfHour,
} from "../../lib/eventUtils";
import { X, Trash2, Lock } from "lucide-react";
import { useDialog } from "../../hooks/useDialog";

/** 编辑器目标：新建（带草稿默认值）或编辑既有事件 */
export type EditorTarget =
  | { mode: "create"; draft?: Partial<EventItem> }
  | { mode: "edit"; event: EventItem };

const inputStyle = {
  background: "var(--bg-tertiary)",
  borderColor: "var(--border)",
  color: "var(--text-primary)",
} as const;

const fieldLabels = {
  title: "标题", location: "地点", description: "描述", color: "颜色", visibility: "可见性",
};

function timeLabel(event: Pick<EventItem, "start_time" | "end_time" | "all_day">) {
  const start = toLocalInput(event.start_time);
  const end = toLocalInput(event.end_time);
  return event.all_day
    ? `全天 ${start.slice(0, 10)} 至 ${toLocalInput(new Date(Date.parse(event.end_time) - 1).toISOString()).slice(0, 10)}`
    : `${start.replace("T", " ")} 至 ${end.replace("T", " ")}`;
}

export function EventEditor({
  target,
  onClose,
}: {
  target: EditorTarget;
  onClose: () => void;
}) {
  const { localCreate, localUpdate, localDelete, selfId, events, currentUser, localUser } = useEventStore();
  // 表单和比较基准必须来自同一份打开时快照，不能随同步刷新而前移。
  const opened = useRef({ target, selfId, server: getServer() }).current;
  const isCreate = opened.target.mode === "create";
  const existing = opened.target.mode === "edit" ? opened.target.event : null;
  const draft = existing ?? (opened.target.mode === "create" ? opened.target.draft ?? {} : {});
  const accountChanged = opened.selfId !== selfId || opened.server !== getServer();
  const latest = existing ? events.find((e) => e.id === existing.id && !e.deleted) : null;
  const ownerName = existing ? latest?.owner_display_name ?? existing.owner_display_name
    : currentUser?.display_name ?? localUser.display_name;

  // 单机模式下 selfId === "local"，本地事件 owner_id 也是 "local" → 一定可编辑。
  const isOwner = !accountChanged && (isCreate || isOwnerOf(existing!, selfId));
  const removed = isOwner && existing && !latest;
  const composing = useRef(false);

  const [title, setTitle] = useState(draft.title ?? "");
  const [location, setLocation] = useState(draft.location ?? "");
  const [description, setDescription] = useState(draft.description ?? "");
  const [color, setColor] = useState(() => eventColorKey(draft.color ?? (isCreate ? useEventStore.getState().localUser.color : "blue")));
  const [visibility, setVisibility] = useState<EventItem["visibility"]>(
    draft.visibility ?? "busy"
  );
  const [allDay, setAllDay] = useState<boolean>(draft.all_day ?? false);
  // 新建时若调用方没给默认时间，兜底为“下一个整点半 + 30 分钟”，
  // 避免出现空时间导致“点创建没反应”。
  const fallbackStart = nextHalfHour().toISOString();
  const initStart = draft.start_time || fallbackStart;
  const [startStr, setStartStr] = useState(() => toLocalInput(initStart));
  const [endStr, setEndStr] = useState(() => {
    const end = draft.end_time ? Date.parse(draft.end_time) : Date.parse(initStart) + 30 * 60 * 1000;
    if (!Number.isFinite(end)) return "";
    return toLocalInput(new Date(allDay ? end - 1 : end).toISOString());
  });
  const initialTime = useRef({ allDay, startStr, endStr }).current;
  const [review, setReview] = useState<{ event: EventItem; differences: string[] } | null>(null);
  const [error, setError] = useState("");
  const [showDetails, setShowDetails] = useState(Boolean(draft.location || draft.description));
  const [confirmDelete, setConfirmDelete] = useState(false);

  // C03：切换全天时保留原计时时段。记录最近一次非全天的起止值，
  // 反选全天时恢复；没有原计时值（新建）才用 09:00–09:30 兜底。
  const lastTimed = useRef<{ start: string; end: string } | null>(null);
  const toggleAllDay = (checked: boolean) => {
    setAllDay(checked);
    if (checked) {
      lastTimed.current = startStr && endStr ? { start: startStr, end: endStr } : null;
      // C03：原结束恰好为零点（排他）时，最后占用日是前一天，
      // 否则勾全天会把 15日23:30–16日00:00 变成覆盖 48 小时。
      const startDate = startStr.slice(0, 10);
      const endDate = endStr.slice(0, 10);
      if (endDate < startDate) { setEndStr(startDate); return; }
      if (endDate !== startDate && endStr.slice(11, 16) === "00:00") {
        const d = new Date(`${endDate}T00:00`);
        d.setDate(d.getDate() - 1);
        setEndStr(toLocalInput(d.toISOString()).slice(0, 10));
      }
    } else {
      const t = lastTimed.current;
      // 仅恢复时刻，保留勾选全天期间对日期的修改。
      const startDay = startStr.slice(0, 10);
      let endDay = endStr.slice(0, 10);
      if (endDay && t?.end.endsWith("T00:00") && t.end > t.start) {
        const next = new Date(`${endDay}T00:00`);
        next.setDate(next.getDate() + 1);
        endDay = toLocalInput(next.toISOString()).slice(0, 10);
      }
      setStartStr(startDay ? `${startDay}T${t?.start.slice(11) ?? "09:00"}` : "");
      setEndStr(endDay ? `${endDay}T${t?.end.slice(11) ?? "09:30"}` : "");
    }
  };

  const [saving, setSaving] = useState(false);
  const [discardRequested, setDiscardRequested] = useState(false);
  const snapshot = JSON.stringify([title, location, description, color, visibility, allDay, startStr, endStr]);
  const initialSnapshot = useRef(snapshot);
  const requestClose = () => {
    if (saving) return;
    if (discardRequested) { setDiscardRequested(false); return; }
    if (snapshot !== initialSnapshot.current) { setDiscardRequested(true); return; }
    onClose();
  };
  const dialogRef = useDialog(requestClose);
  const titleRef = useRef<HTMLInputElement | null>(null);

  // 打开即聚焦标题，确保“点开就能打字”
  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.focus();
    // 编辑已有标题时全选，方便直接覆盖输入
    if (!isCreate && el.value) el.select();
  }, [isCreate]);

  const handleSave = async (confirmed?: EventItem, asCopy = false) => {
    if (!isOwner || saving) return;
    setError("");
    setReview(null);
    const state = useEventStore.getState();
    if (opened.selfId !== state.selfId || opened.server !== getServer()) {
      setError("账号或服务器已切换，请回到原账号后再保存。");
      return;
    }
    const trimmed = title.trim();
    if (!trimmed) {
      setError("请输入事件标题");
      titleRef.current?.focus();
      return;
    }
    const startValue = allDay ? `${startStr.slice(0, 10)}T00:00` : startStr;
    const endDate = new Date(`${endStr.slice(0, 10)}T00:00`);
    endDate.setDate(endDate.getDate() + 1);
    const endValue = allDay ? (isNaN(endDate.getTime()) ? "" : toLocalInput(endDate.toISOString())) : endStr;
    const timeChanged = !existing || allDay !== initialTime.allDay ||
      startStr !== initialTime.startStr || endStr !== initialTime.endStr;
    const rangeErr = timeChanged && validateRange(startValue, endValue);
    if (rangeErr) {
      setError(rangeErr);
      return;
    }
    // 只改标题时保留原始秒数、时区及全天边界，避免分钟精度的输入框改写它们。
    const time = {
      all_day: allDay,
      start_time: timeChanged ? fromLocalInput(startValue) : existing!.start_time,
      end_time: timeChanged ? fromLocalInput(endValue) : existing!.end_time,
    };
    const fields = {
      title: trimmed,
      location: location.trim(),
      description: description.trim(),
      color,
      visibility,
    };
    setSaving(true);
    try {
      const current = state.events.find((e) => e.id === existing?.id && !e.deleted);
      if (!existing || (asCopy && !current)) {
        await localCreate({ ...fields, ...time });
      } else {
        if (!current || asCopy || current.owner_id !== existing.owner_id) {
          setError("日程状态已变化，草稿已保留，请重新核对。");
          return;
        }
        const patch: Record<string, unknown> = {};
        const differences: string[] = [];
        for (const key of Object.keys(fieldLabels) as (keyof typeof fieldLabels)[]) {
          const before = key === "color" ? eventColorKey(existing.color) : existing[key] ?? "";
          const now = key === "color" ? eventColorKey(current.color) : current[key] ?? "";
          if (fields[key] === before.trim() || fields[key] === now) continue;
          patch[key] = fields[key];
          if (before !== now) differences.push(`${fieldLabels[key]}已改为「${now || "空"}」，你的修改为「${fields[key] || "空"}」`);
        }
        // 起止和全天标记作为整体校验，不能把两次独立移动拼成一个时段。
        if (timeChanged) {
          const matchesCurrent = (value: typeof time) => value.all_day === current.all_day &&
            Date.parse(value.start_time) === Date.parse(current.start_time) &&
            Date.parse(value.end_time) === Date.parse(current.end_time);
          if (!matchesCurrent(time)) {
            Object.assign(patch, time);
            if (!matchesCurrent(existing)) differences.push(`时间已改为「${timeLabel(current)}」，你的修改为「${timeLabel(time)}」`);
          }
        }
        if (differences.length && (!confirmed || !sameEvent(current, confirmed))) {
          setReview({ event: current, differences });
          return;
        }
        if (Object.keys(patch).length) await localUpdate(existing.id, patch, current);
      }
      onClose();
    } catch (cause) {
      const reason = cause instanceof Error && /日程|账号|服务器/.test(cause.message)
        ? cause.message : "请检查设备存储空间后重试";
      setError(`保存失败，${reason}。输入内容已保留。`);
    } finally { setSaving(false); }
  };

  const handleDelete = async () => {
    if (!isOwner || !existing || saving) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setSaving(true);
    try { await localDelete(existing.id, existing); onClose(); }
    catch {
      setConfirmDelete(false);
      setError("删除失败，请确认日程是否已被修改或删除，重新打开后再试。");
    }
    finally { setSaving(false); }
  };

  return (
    <div
      className="fixed inset-0 flex items-center justify-center z-50"
      style={{ background: "var(--scrim)" }}
      onClick={requestClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={isCreate ? "新建事件" : "编辑事件"}
        tabIndex={-1}
        className="max-h-[calc(100dvh-24px)] flex flex-col overflow-hidden rounded-2xl"
        style={{
          width: "min(420px, calc(100vw - 20px))",
          background: "var(--bg-secondary)",
          boxShadow: "var(--shadow-popup)",
          border: "1px solid var(--border)",
        }}
        onClick={(e) => e.stopPropagation()}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDownCapture={(e) => {
          if (composing.current && (e.key === "Escape" || e.key === "Enter")) e.stopPropagation();
        }}
        onChangeCapture={() => setReview(null)}
      >
        {/* Header */}
        <div className="shrink-0 flex items-center justify-between px-4 pt-4 pb-3">
          <h3 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            {isCreate ? "新建事件" : "编辑事件"}
          </h3>
          <button
            onClick={requestClose}
            aria-label="关闭"
            className="pressable"
            style={{ color: "var(--text-tertiary)" }}
          >
            <X size={16} />
          </button>
        </div>

        <div className="min-h-0 overflow-y-auto px-4 pb-3 space-y-3">
        {discardRequested && (
          <div role="alert" className="text-xs rounded-lg p-3 space-y-2" style={{ background: "var(--bg-tertiary)" }}>
            <p>放弃未保存的修改？</p>
            <button className="pressable mr-3" onClick={() => setDiscardRequested(false)}>继续编辑</button>
            <button className="pressable text-[color:var(--danger)]" onClick={onClose}>放弃修改</button>
          </div>
        )}
        {!isOwner && (
          <div
            className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg"
            style={{ background: "var(--warning-soft)", color: "var(--warning)" }}
          >
            <Lock size={12} />
            {accountChanged ? "账号或服务器已切换，请回到原账号后继续编辑。" : "只读：这是其他同事的日程，仅创建者可以修改"}
          </div>
        )}

        {ownerName && !accountChanged && (
          <div className="text-xs break-all" style={{ color: "var(--text-tertiary)" }}>
            创建者：{ownerName}
          </div>
        )}

        {/* Title */}
        <div>
          <label className="text-xs mb-1 block" style={{ color: "var(--text-secondary)" }}>
            标题（必填）
          </label>
          <input
            ref={titleRef}
            type="text"
            value={title}
            disabled={!isOwner || saving}
            onChange={(e) => {
              setTitle(e.target.value);
              if (error) setError("");
            }}
            onKeyDown={(e) => {
              // C05：输入法组合期间的 Enter/Esc 留给候选词确认，不触发保存。
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                handleSave();
              }
            }}
            placeholder="例如：产品评审 / 与客户午餐"
            maxLength={512}
            aria-label="事件标题"
            className="w-full px-3 py-2 rounded-lg text-sm border outline-none"
            style={inputStyle}
          />
        </div>

        {/* Time */}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="text-xs mb-1 block" style={{ color: "var(--text-secondary)" }}>
              开始
            </label>
            <input
              type={allDay ? "date" : "datetime-local"}
              value={allDay ? startStr.slice(0, 10) : startStr}
              disabled={!isOwner || saving}
              onChange={(e) => setStartStr(e.target.value)}
              aria-label="开始时间"
              className="w-full px-2 py-1.5 rounded-lg text-xs border outline-none"
              style={inputStyle}
            />
          </div>
          <div>
            <label className="text-xs mb-1 block" style={{ color: "var(--text-secondary)" }}>
              {allDay ? "结束日期（含当天）" : "结束"}
            </label>
            <input
              type={allDay ? "date" : "datetime-local"}
              value={allDay ? endStr.slice(0, 10) : endStr}
              disabled={!isOwner || saving}
              onChange={(e) => setEndStr(e.target.value)}
              aria-label="结束时间"
              className="w-full px-2 py-1.5 rounded-lg text-xs border outline-none"
              style={inputStyle}
            />
          </div>
        </div>

        <label className="flex items-center gap-2 text-xs" style={{ color: "var(--text-secondary)" }}>
          <input
            type="checkbox"
            checked={allDay}
            disabled={!isOwner || saving}
            onChange={(e) => toggleAllDay(e.target.checked)}
            aria-label="全天"
          />
          全天事件
        </label>


        <p className="text-xs" style={{ color: "var(--text-secondary)" }}>时间按设备时区：{Intl.DateTimeFormat().resolvedOptions().timeZone}</p>
        <button type="button" className="text-xs underline pressable" aria-expanded={showDetails} onClick={() => setShowDetails(!showDetails)}>
          {showDetails ? "收起更多选项" : "更多选项（地点、描述、颜色）"}
        </button>
        <div hidden={!showDetails} className="space-y-3">
        {/* Location */}
        <input
          type="text"
          value={location}
          disabled={!isOwner || saving}
          maxLength={512}
          onChange={(e) => setLocation(e.target.value)}
          placeholder="地点…"
          aria-label="地点"
          className="w-full px-3 py-2 rounded-lg text-sm border outline-none"
          style={inputStyle}
        />

        {/* Description */}
        <textarea
          value={description}
          disabled={!isOwner || saving}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="描述…"
          rows={3}
          aria-label="描述"
          className="w-full px-3 py-2 rounded-lg text-sm border outline-none resize-none"
          style={inputStyle}
        />

        {/* Color */}
        <div>
          <label className="text-xs mb-2 block" style={{ color: "var(--text-secondary)" }}>
            颜色
          </label>
          <div className="flex items-center gap-3">
            <div className="flex gap-2">
              {COLORS.map((c) => (
                <ColorSwatch
                  key={c.key}
                  color={c.value}
                  label={`颜色 ${c.key}`}
                  selected={color === c.key}
                  disabled={!isOwner || saving}
                  onClick={() => { setReview(null); setColor(c.key); }}
                />
              ))}
            </div>
            <div
              className="flex-1 h-8 rounded-lg flex items-center justify-center text-xs font-medium"
              style={{
                background: eventColor(color),
                color: colorForeground(eventColor(color)),
              }}
            >
              预览
            </div>
          </div>
        </div>

        </div>
        {/* Visibility */}
        {isOwner && (
          <div>
            <label className="text-xs mb-2 block" style={{ color: "var(--text-secondary)" }}>
              可见性
            </label>
            <div className="segmented">
              {(["private", "busy", "public"] as const).map((v) => (
                <button
                  key={v}
                  aria-pressed={visibility === v}
                  disabled={saving}
                  className={visibility === v ? "active" : ""}
                  onClick={() => { setReview(null); setVisibility(v); }}
                >
                  {v === "private" ? "私有" : v === "busy" ? "忙碌" : "公开"}
                </button>
              ))}
            </div>
            <div
              className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg mt-2"
              style={{
                background: visibility === "private" ? "var(--bg-tertiary)" : visibility === "busy" ? "var(--warning-soft)" : "var(--accent-soft)",
                color: visibility === "private" ? "var(--text-secondary)" : visibility === "busy" ? "var(--warning)" : "var(--accent)",
              }}
            >
              <Lock size={12} />
              {visibility === "private" ? "仅自己可见" : visibility === "busy" ? "同事可以看到你的姓名和忙碌时段，看不到标题、地点和描述" : "同事可以查看姓名、标题、地点和描述"}
            </div>
          </div>
        )}

        {removed && (
          <div role="alert">
            <p>原日程已删除，草稿已保留。</p>
            <button disabled={saving} onClick={() => void handleSave(undefined, true)}>另存为新日程</button>
            <button disabled={saving} onClick={onClose}>放弃我的修改</button>
          </div>
        )}
        {review && isOwner && latest && (
          <div role="alert">
            <p>编辑期间日程已更新，请核对以下差异。</p>
            {review.differences.map((line) => <p key={line}>{line}</p>)}
            <button disabled={saving} onClick={() => void handleSave(review.event)}>保留我的修改</button>
            <button disabled={saving} onClick={() => setReview(null)}>继续编辑</button>
          </div>
        )}
        {error && (
          <div role="alert"
            className="text-xs px-2.5 py-1.5 rounded-lg"
            style={{ background: "var(--danger-soft)", color: "var(--danger)" }}
          >
            {error}
          </div>
        )}

        </div>
        {/* Keep primary actions visible even when expanded content needs scrolling. */}
        <div className="shrink-0 flex gap-2 px-4 py-3 border-t" style={{ borderColor: "var(--border)" }}>
          {isOwner && existing && !removed && (
            <button
              className="py-2 px-3 rounded-lg text-xs pressable"
              style={{
                background: confirmDelete ? "#B91C1C" : "var(--danger-soft)",
                color: confirmDelete ? "#fff" : "var(--danger)",
              }}
              disabled={saving}
              onClick={handleDelete}
            >
              {confirmDelete ? "确认删除" : "删除"} <Trash2 size={12} className="inline" />
            </button>
          )}
          <div className="flex-1" />
          <button
            className="py-2 px-3 rounded-lg text-xs pressable"
            style={{ border: "1px solid var(--border)", color: "var(--text-secondary)" }}
            onClick={requestClose}
          >
            取消
          </button>
          <button
            className="flex-1 py-2 rounded-lg text-xs font-medium pressable"
            style={{
              background: isOwner ? "var(--accent)" : "var(--bg-tertiary)",
              color: isOwner ? "var(--on-accent)" : "var(--text-tertiary)",
            }}
            disabled={!isOwner || saving || !!removed}
            onClick={() => void handleSave()}
          >
            {saving ? "保存中…" : isCreate ? "创建" : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}

