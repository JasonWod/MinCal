import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { EventItem } from "../components/TrayPopup/EventItem";
import type { EventItem as EventItemType } from "../lib/types";
import { useEventStore } from "../stores/eventStore";
import { getPrefs } from "../lib/prefs";

afterEach(cleanup);

function ev(over: Partial<EventItemType> = {}): EventItemType {
  return {
    id: "e1",
    owner_id: "local",
    title: "产品评审",
    start_time: "2026-10-26T02:00:00.000Z",
    end_time: "2026-10-26T03:00:00.000Z",
    visibility: "busy",
    all_day: false,
    created_at: "2026-10-26T01:00:00.000Z",
    updated_at: "2026-10-26T01:00:00.000Z",
    version: 1,
    ...over,
  };
}

describe("托盘事件卡片：脱敏逻辑（回归：自己的日程被显示成 Busy）", () => {
  it("自己的 busy 事件显示真实标题", () => {
    render(<EventItem event={ev({ visibility: "busy", owner_id: "local" })} isToday={false} />);
    expect(screen.getByText(/产品评审/)).toBeTruthy();
    expect(screen.queryByText("忙碌")).toBeNull();
  });

  it("同事的 busy 事件只显示“忙碌”，不泄露标题", () => {
    render(<EventItem event={ev({ owner_id: "u-9", title: "机密面谈" })} isToday={false} />);
    expect(screen.getByText("忙碌")).toBeTruthy();
    expect(screen.queryByText(/机密面谈/)).toBeNull();
  });

  it("同事的 private 事件完全不渲染", () => {
    const { container } = render(
      <EventItem event={ev({ owner_id: "u-9", visibility: "private" })} isToday={false} />
    );
    expect(container.textContent).toBe("");
  });

  it("自己的 private 事件正常显示（带锁标记）", () => {
    render(<EventItem event={ev({ visibility: "private" })} isToday />);
    expect(screen.getByText(/产品评审/)).toBeTruthy();
  });

  it("public 事件始终显示真实标题", () => {
    render(<EventItem event={ev({ owner_id: "u-9", visibility: "public" })} isToday={false} />);
    expect(screen.getByText(/产品评审/)).toBeTruthy();
  });

  it("显示同步事件的创建者署名", () => {
    render(
      <EventItem
        event={ev({ owner_id: "u-9", visibility: "busy", owner_display_name: "张三" })}
        isToday={false}
      />
    );
    expect(screen.getByText("张三")).toBeTruthy();
    expect(screen.getByText("忙碌")).toBeTruthy();
  });
});

describe("托盘事件卡片：交互入口", () => {
  it("左键点击 → 触发编辑回调", () => {
    const onEdit = vi.fn();
    render(<EventItem event={ev()} isToday={false} onEdit={onEdit} />);
    fireEvent.click(screen.getByRole("button", { name: /产品评审/ }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onEdit.mock.calls[0][0].id).toBe("e1");
  });

  it("右键 → 自定义菜单回调，且阻止浏览器默认菜单", () => {
    const onMenu = vi.fn();
    render(<EventItem event={ev()} isToday={false} onMenu={onMenu} />);
    const el = screen.getByRole("button", { name: /产品评审/ });
    const e = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 42,
      clientY: 24,
    });
    el.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(onMenu).toHaveBeenCalledTimes(1);
    expect((onMenu.mock.calls[0][1] as any).clientX).toBe(42);
  });

  it("键盘 Enter 也可打开编辑", () => {
    const onEdit = vi.fn();
    render(<EventItem event={ev()} isToday={false} onEdit={onEdit} />);
    fireEvent.keyDown(screen.getByRole("button", { name: /产品评审/ }), { key: "Enter" });
    expect(onEdit).toHaveBeenCalledTimes(1);
  });
});

describe("托盘事件卡片：归属可见性（用户上报：别人看不出是谁的日程）", () => {
  const bob = {
    id: "u-9",
    username: "bob",
    display_name: "鲍勃",
    timezone: "Asia/Shanghai",
    color: "#524AE9",
  };

  const setupSelf = () =>
    useEventStore.setState({
      selfId: "local",
      users: [bob],
      localUser: { id: "local", display_name: "爱丽丝", timezone: "Asia/Shanghai", color: "#FC5000" },
    });

  afterEach(() => {
    useEventStore.setState({ users: [] });
  });

  it("自己的事件标注“我”", () => {
    setupSelf();
    render(<EventItem event={ev({ owner_id: "local" })} isToday={false} />);
    expect(screen.getByTestId("event-owner").textContent).toBe("我");
  });

  it("同事事件显示其姓名，且标签用该同事的身份色", () => {
    setupSelf();
    render(<EventItem event={ev({ owner_id: "u-9", visibility: "public" })} isToday={false} />);
    const chip = screen.getByTestId("event-owner");
    expect(chip.textContent).toBe("鲍勃");
    expect(chip.style.background).toBe("rgb(82, 74, 233)");
  });

  it("同事 busy 事件：标题仍脱敏为“忙碌”，但归属与身份色必须保留", () => {
    setupSelf();
    render(<EventItem event={ev({ owner_id: "u-9", title: "机密面谈" })} isToday={false} />);
    expect(screen.getByText("忙碌")).toBeTruthy();
    expect(screen.queryByText(/机密面谈/)).toBeNull();
    const chip = screen.getByTestId("event-owner");
    expect(chip.textContent).toBe("鲍勃");
    expect(chip.style.background).toBe("rgb(82, 74, 233)");
  });

  it("目录里查不到的人不得误标成“我”", () => {
    setupSelf();
    useEventStore.setState({ users: [] });
    render(<EventItem event={ev({ owner_id: "u-404", visibility: "public" })} isToday={false} />);
    const chip = screen.getByTestId("event-owner");
    expect(chip.textContent).toBe("未知同事");
    expect(chip.textContent).not.toBe("我");
  });

  it("事件自带 color 时，颜色条用事件色（所有者显式覆盖）", () => {
    setupSelf();
    const { container } = render(
      <EventItem event={ev({ owner_id: "u-9", visibility: "public", color: "#F5F28E" })} isToday={false} />
    );
    const bar = container.querySelector(".event-bar") as HTMLElement;
    expect(bar.style.background).toBe("rgb(245, 242, 142)");
  });

  it("未显式上色时，颜色条回落到所有者身份色", () => {
    setupSelf();
    const { container } = render(
      <EventItem event={ev({ owner_id: "u-9", visibility: "public" })} isToday={false} />
    );
    const bar = container.querySelector(".event-bar") as HTMLElement;
    expect(bar.style.background).toBe("rgb(82, 74, 233)");
  });

  it("无障碍：aria-label 同时包含标题与归属", () => {
    setupSelf();
    render(<EventItem event={ev({ owner_id: "u-9", visibility: "public", title: "季度复盘" })} isToday={false} />);
    expect(screen.getByRole("button").getAttribute("aria-label")).toContain("鲍勃");
  });
});

describe("prefs: 旧默认靛蓝迁移到 Caldera 熔橙", () => {
  afterEach(() => localStorage.clear());

  it("历史遗留的默认色被迁成熔橙", () => {
    localStorage.setItem("mincal_prefs", JSON.stringify({ display_name: "张三", color: "#4F46E5" }));
    expect(getPrefs().color).toBe("#FC5000");
  });

  it("用户自选的其它颜色必须原样保留，不得被迁走", () => {
    localStorage.setItem("mincal_prefs", JSON.stringify({ display_name: "张三", color: "#10B981" }));
    expect(getPrefs().color).toBe("#10B981");
  });

  it("全新安装默认就是熔橙", () => {
    expect(getPrefs().color).toBe("#FC5000");
  });
});

