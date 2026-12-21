import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TrayPopup } from "../components/TrayPopup";
import { showContextMenu, closeContextMenu, item } from "../stores/menuStore";

// 托盘窗的收起动作依赖 Tauri；把整层换成可断言的桩，
// 并用返回值区分“真机可隐藏”与“纯浏览器无窗口可藏”。
const tauri = vi.hoisted(() => ({
  hide: vi.fn(async () => true),
  showMain: vi.fn(async () => true),
}));
vi.mock("../lib/tauri", () => ({
  hideTrayPopup: tauri.hide,
  showMainWindow: tauri.showMain,
  hideMainWindow: vi.fn(async () => true),
}));

afterEach(() => {
  cleanup();
  closeContextMenu();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

beforeEach(() => {
  tauri.hide.mockResolvedValue(true);
  window.location.hash = "";
});

describe("托盘小窗：窗口自身要能收起（回归：只能靠再点托盘图标）", () => {
  it("双击日期或空白处打开日历，按钮和编辑中的草稿不受影响", async () => {
    const { container } = render(<TrayPopup />);
    fireEvent.doubleClick(container.querySelector(".tray-date b")!);
    await Promise.resolve();
    expect(tauri.showMain).toHaveBeenCalledTimes(1);
    expect(tauri.hide).toHaveBeenCalledTimes(1);
    fireEvent.doubleClick(screen.getAllByText("暂无安排")[0]);
    fireEvent.doubleClick(screen.getByRole("button", { name: "后一天" }));
    fireEvent.click(screen.getByRole("button", { name: "快速新建日程" }));
    fireEvent.doubleClick(container.querySelector(".tray-date")!);
    expect(tauri.showMain).toHaveBeenCalledTimes(2);
  });

  it("头部提供「隐藏小窗」图标", () => {
    render(<TrayPopup />);
    expect(screen.getByRole("button", { name: "隐藏小窗" })).toBeTruthy();
  });

  it("点击隐藏图标 → 调用 Tauri 隐藏托盘窗", async () => {
    render(<TrayPopup />);
    fireEvent.click(screen.getByRole("button", { name: "隐藏小窗" }));
    expect(tauri.hide).toHaveBeenCalledTimes(1);
  });

  it("隐藏图标不会被当成拖拽区，且提示如何再次打开", () => {
    render(<TrayPopup />);
    const btn = screen.getByRole("button", { name: "隐藏小窗" });
    expect(btn.hasAttribute("data-tauri-drag-region")).toBe(false);
    expect(btn.getAttribute("title")).toContain("托盘图标可再次打开");
  });
});

describe("纯浏览器下的回退（避免成死按钮）", () => {
  it("无原生窗口可藏时退回 #/main", async () => {
    tauri.hide.mockResolvedValueOnce(false);
    render(<TrayPopup />);
    fireEvent.click(screen.getByRole("button", { name: "隐藏小窗" }));
    await Promise.resolve();
    await Promise.resolve();
    expect(window.location.hash).toBe("#/main");
  });

  it("真机隐藏成功时不应改路由", async () => {
    render(<TrayPopup />);
    fireEvent.click(screen.getByRole("button", { name: "隐藏小窗" }));
    await Promise.resolve();
    await Promise.resolve();
    expect(window.location.hash).toBe("");
  });
});

describe("Esc 收起小窗（浮层守卫）", () => {
  it("没有浮层时 Esc 收起小窗", () => {
    render(<TrayPopup />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(tauri.hide).toHaveBeenCalledTimes(1);
  });

  it("设置浮层开着时 Esc 只关设置，不能把小窗一起藏掉", () => {
    render(<TrayPopup />);
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    expect(screen.getByRole("dialog", { name: "设置" })).toBeTruthy();
    tauri.hide.mockClear();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(tauri.hide).not.toHaveBeenCalled();
  });

  it("快速新建浮层开着时 Esc 不藏小窗", () => {
    render(<TrayPopup />);
    fireEvent.click(screen.getByRole("button", { name: "快速新建日程" }));
    tauri.hide.mockClear();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(tauri.hide).not.toHaveBeenCalled();
  });

  it("右键菜单开着时 Esc 交给菜单，不藏小窗", () => {
    render(<TrayPopup />);
    showContextMenu([item("x", "测试项", () => {})], 10, 10);
    tauri.hide.mockClear();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(tauri.hide).not.toHaveBeenCalled();
  });

  it("卸载后不再响应 Esc（监听器不泄漏）", () => {
    const { unmount } = render(<TrayPopup />);
    unmount();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(tauri.hide).not.toHaveBeenCalled();
  });
});
