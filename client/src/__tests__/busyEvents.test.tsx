import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { FullCalendar } from "../components/Calendar";
import { useEventStore, disconnectWS } from "../stores/eventStore";
import type { EventItem } from "../lib/types";

// 与 interactionFlows.test.tsx 相同的做法：mock 掉 @fullcalendar/react，
// 直接驱动组件传给日历的 props，验证 US-003 的脱敏与只读行为。
const calendar = vi.hoisted(() => ({ props: {} as any }));
vi.mock("@fullcalendar/react", async () => {
  const React = await import("react");
  return { default: React.forwardRef((_props: any, _ref: any) => {
    calendar.props = _props;
    return null;
  }) };
});

afterEach(() => {
  cleanup();
  disconnectWS();
  vi.restoreAllMocks();
  localStorage.clear();
});

function makeEvent(overrides: Partial<EventItem> = {}): EventItem {
  return {
    id: "e-other",
    owner_id: "u-100",
    owner_display_name: "张三",
    title: "机密评审会",
    description: "不该泄露的描述",
    start_time: "2027-02-12T10:00:00.000Z",
    end_time: "2027-02-12T11:00:00.000Z",
    visibility: "busy",
    all_day: false,
    created_at: "2027-02-12T09:00:00.000Z",
    updated_at: "2027-02-12T09:00:00.000Z",
    version: 1,
    ...overrides,
  };
}

function setup(events: EventItem[], selfId = "me") {
  useEventStore.setState({ events, selfId });
  render(<FullCalendar />);
  return calendar.props.events as any[];
}

describe("US-003 他人忙碌事件脱敏渲染", () => {
  it("他人 busy 事件只渲染「忙碌」，不含标题与描述", () => {
    const [ev] = setup([makeEvent()]);
    expect(ev.title).toContain("忙碌");
    expect(ev.title).not.toContain("机密评审会");
    expect(ev.title).not.toContain("不该泄露的描述");
  });

  it("他人 busy 事件为块状、只读，并带 mincal-busy 样式类", () => {
    const [ev] = setup([makeEvent()]);
    expect(ev.editable).toBe(false);
    expect(ev.startEditable).toBe(false);
    expect(ev.durationEditable).toBe(false);
    expect(ev.display).toBe("block");
    expect(ev.classNames).toContain("mincal-busy");
    // 灰色系背景，而非用户自选色
    expect(ev.backgroundColor).toBe("#8E8E93");
  });

  it("自己的事件不受影响：可编辑、无 busy 样式", () => {
    const [ev] = setup([makeEvent({ id: "e-self", owner_id: "me", owner_display_name: undefined })]);
    expect(ev.title).toBe("机密评审会");
    expect(ev.editable).toBe(true);
    expect(ev.startEditable).toBe(true);
    expect(ev.durationEditable).toBe(true);
    expect(ev.classNames ?? []).not.toContain("mincal-busy");
  });
});

describe("US-003 他人忙碌事件不可交互", () => {
  it("eventClick 早退：不打开编辑器，只给出忙碌提示", () => {
    setup([makeEvent()]);
    act(() => calendar.props.eventClick({ event: { id: "e-other" } }));
    expect(screen.getByRole("status").textContent).toContain("忙碌");
    expect(screen.queryByLabelText("开始时间")).toBeNull();
  });

  it("eventDrop / eventResize 对他人事件直接 revert，不写入 store", () => {
    setup([makeEvent()]);
    const drop = { event: { id: "e-other", start: new Date("2027-03-01T09:00:00Z"), end: new Date("2027-03-01T10:00:00Z"), allDay: false }, revert: vi.fn() };
    const resize = { event: { id: "e-other", start: new Date("2027-02-12T10:00:00Z"), end: new Date("2027-02-12T12:00:00Z"), allDay: false }, revert: vi.fn() };
    calendar.props.eventDrop(drop);
    calendar.props.eventResize(resize);
    expect(drop.revert).toHaveBeenCalledTimes(1);
    expect(resize.revert).toHaveBeenCalledTimes(1);
    const stored = useEventStore.getState().events[0];
    expect(stored.start_time).toBe("2027-02-12T10:00:00.000Z");
    expect(stored.end_time).toBe("2027-02-12T11:00:00.000Z");
  });
});