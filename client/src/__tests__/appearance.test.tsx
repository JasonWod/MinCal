import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AppearancePanel } from "../components/AppearancePanel";
import { getAppearance, getWorkspaceId, setAppearance } from "../lib/workspace";
import { TrayPopup } from "../components/TrayPopup";
import { useEventStore } from "../stores/eventStore";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  setAppearance({ theme: "default", material: "auto", reduceMotion: false });
});

it("主题、材质与动态偏好落盘，收到另一窗口通知时刷新，不改变工作区", () => {
  const workspace = getWorkspaceId();
  render(<AppearancePanel />);
  for (const name of ["深色", "液态玻璃", "减少动态效果"]) fireEvent.click(screen.getByText(name));
  expect(getAppearance()).toEqual({theme:"dark", material:"glass", reduceMotion:true});
  const root = document.documentElement;
  expect(root.classList.contains("dark")).toBe(true);
  expect(root.dataset.motion).toBe("reduced");
  const prefs = JSON.parse(localStorage.getItem("mincal_workspace")!);
  localStorage.setItem("mincal_workspace",JSON.stringify({...prefs,theme:"light",material:"solid"}));
  act(() => { window.dispatchEvent(new StorageEvent("storage",{key:"mincal_workspace"})); });
  expect(root.classList.contains("dark")).toBe(false);
  expect(root.dataset.material).toBe("solid");
  expect(screen.getByText("实色").getAttribute("aria-pressed")).toBe("true");
  expect(getWorkspaceId()).toBe(workspace);
});

it("跨午夜保留快速新建草稿，改日期联动顶栏，输入法确认不触发保存", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 50));
  render(<TrayPopup />);
  fireEvent.click(screen.getByLabelText("快速新建日程"));
  const title = screen.getByLabelText("事件标题") as HTMLInputElement;
  fireEvent.change(title, {target:{value:"跨年"}});
  act(() => { vi.advanceTimersByTime(65_000); });
  const date = screen.getByLabelText("日程日期") as HTMLInputElement;
  expect(date.value).toBe("2026-12-31");
  fireEvent.change(date,{target:{value:"2027-01-02"}});
  expect(document.querySelector(".tray-head")?.textContent).toContain("1月2日");
  fireEvent.compositionStart(title);
  expect(fireEvent.keyDown(title,{key:"Enter",isComposing:true})).toBe(false);
  fireEvent.keyDown(title,{key:"Escape",isComposing:true});
  fireEvent.compositionEnd(title);
  expect(title.value).toBe("跨年");
  expect(useEventStore.getState().events).toHaveLength(0);
  expect(screen.queryByText("放弃修改")).toBeNull();
  fireEvent.keyDown(title,{key:"Escape"});
  expect(screen.getByText("放弃修改")).toBeTruthy();
});
