// US-013：冲突对话框与托盘同步状态。
// 覆盖：冲突并排渲染、保留本地 / 采用远端两个分支、徽标计数、状态行渲染、
// 「立即同步」按钮与窗口焦点刷新（5s 去重）。
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { ConflictDialog } from "../components/ConflictDialog";
import { TrayPopup } from "../components/TrayPopup";
import { useEventStore } from "../stores/eventStore";
import { useSyncExecutorStore } from "../sync/syncExecutor";
import { recordConflict, loadConflicts } from "../sync/outbox";
import type { EventItem } from "../lib/types";

afterEach(() => {
  cleanup();
  useSyncExecutorStore.setState({ pending: 0, running: false, lastError: null, lastDoneAt: null });
});

function seedEvent(over: Partial<EventItem> = {}): EventItem {
  return {
    id: "e1",
    owner_id: "local",
    title: "旧标题",
    start_time: "2026-12-18T01:00:00.000Z",
    end_time: "2026-12-18T02:00:00.000Z",
    visibility: "busy",
    all_day: false,
    created_at: "2026-12-18T00:00:00.000Z",
    updated_at: "2026-12-18T00:00:00.000Z",
    version: 3,
    ...over,
  };
}

function seedConflict(over: Partial<Parameters<typeof recordConflict>[0]> = {}) {
  recordConflict({
    id: "e1",
    op: "update",
    localSnapshot: {
      id: "e1",
      title: "本地标题",
      start_time: "2026-12-18T01:00:00.000Z",
      end_time: "2026-12-18T02:30:00.000Z",
      all_day: true,
      version: 3,
    },
    serverSnapshot: { version: 7 },
    at: Date.now(),
    ...over,
  });
}

describe("ConflictDialog：并排渲染", () => {
  it("并排展示本地与远端的标题、时间和全天标记", () => {
    seedConflict();
    render(<ConflictDialog onClose={() => {}} />);
    expect(screen.getByText("本地版本")).toBeTruthy();
    expect(screen.getByText("服务器版本 v7")).toBeTruthy();
    expect(screen.getByText("本地标题")).toBeTruthy();
    expect(screen.getByText("全天")).toBeTruthy();
    // 两个版本列并排（grid-cols-2 容器内恰好两列）
    const columns = screen.getByTestId("conflict-columns");
    expect(columns.children).toHaveLength(2);
  });

  it("无冲突记录时不渲染任何内容", () => {
    const { container } = render(<ConflictDialog onClose={() => {}} />);
    expect(container.textContent).toBe("");
  });
});

describe("ConflictDialog：两个解决分支", () => {
  it("保留本地 → localUpdate 写回本地快照并出队", async () => {
    useEventStore.setState({ events: [seedEvent()] });
    seedConflict();
    const onClose = vi.fn();
    render(<ConflictDialog onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: /保留本地/ }));
    await waitFor(() => expect(loadConflicts()).toHaveLength(0));
    const event = useEventStore.getState().events[0];
    expect(event.title).toBe("本地标题");
    expect(event.all_day).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("采用远端 → localRestore 写回服务器版本号并出队", async () => {
    useEventStore.setState({ events: [seedEvent()] });
    seedConflict();
    const onClose = vi.fn();
    render(<ConflictDialog onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: /采用远端/ }));
    await waitFor(() => expect(loadConflicts()).toHaveLength(0));
    expect(useEventStore.getState().events[0].version).toBe(7);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("解决后仍有其他冲突时展示下一条并提示", async () => {
    useEventStore.setState({ events: [seedEvent(), seedEvent({ id: "e2", title: "旧标题2" })] });
    seedConflict();
    seedConflict({ id: "e2" });
    render(<ConflictDialog onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /采用远端/ }));
    await waitFor(() => expect(loadConflicts()).toHaveLength(1));
    expect(screen.getByText(/同步冲突（1）/)).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("仍有冲突");
  });
});

describe("TrayPopup：冲突计数徽标", () => {
  it("标题区显示未处理冲突数（读 mincal_conflicts）", () => {
    seedConflict();
    seedConflict({ id: "e2" });
    render(<TrayPopup />);
    const badge = screen.getByLabelText("未处理冲突 2");
    expect(badge.textContent).toContain("2");
  });

  it("没有冲突时不显示徽标", () => {
    render(<TrayPopup />);
    expect(screen.queryByLabelText(/未处理冲突/)).toBeNull();
  });
});

describe("TrayPopup：状态行", () => {
  it("在线状态 + 待同步数 + lastError 截断显示", () => {
    useSyncExecutorStore.setState({ pending: 2, lastError: "错".repeat(50) });
    render(<TrayPopup />);
    expect(screen.getByText("在线")).toBeTruthy();
    expect(screen.getByText("待同步 2")).toBeTruthy();
    const err = screen.getByText(/错+…$/);
    expect(err.textContent).toBe("错".repeat(40) + "…");
    expect(screen.getByRole("button", { name: "立即同步" })).toBeTruthy();
  });

  it("navigator.onLine 为 false 或 syncStatus=offline 时显示离线", () => {
    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    try {
      render(<TrayPopup />);
      expect(screen.getByText("离线")).toBeTruthy();
    } finally {
      Object.defineProperty(window.navigator, "onLine", { value: true, configurable: true });
    }
  });

  it("「立即同步」按钮调用 syncNow（同一执行器入口）", () => {
    const spy = vi
      .spyOn(useEventStore.getState(), "syncNow")
      .mockResolvedValue(undefined);
    render(<TrayPopup />);
    fireEvent.click(screen.getByRole("button", { name: "立即同步" }));
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("窗口获得焦点时刷新一次，5 秒内重复聚焦去重", () => {
    const spy = vi
      .spyOn(useEventStore.getState(), "syncNow")
      .mockResolvedValue(undefined);
    render(<TrayPopup />);
    fireEvent.focus(window);
    fireEvent.focus(window);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});