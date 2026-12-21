import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { UpdateNotice, UpdateSettings } from "../components/DesktopUpdate";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function windows() {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows NT 10.0");
}

describe("Windows 自动更新", () => {
  it("浏览器预览及托盘不重复轮询", async () => {
    vi.useFakeTimers();
    const preview = render(<UpdateNotice automatic />);
    await act(() => vi.advanceTimersByTimeAsync(6000));
    preview.unmount();
    windows();
    render(<UpdateNotice />);
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(invoke).not.toHaveBeenCalled();
  });

  it("用户可关闭自动检查，手动检查仍然有效", async () => {
    windows();
    vi.useFakeTimers();
    render(<><UpdateSettings /><UpdateNotice automatic /></>);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(localStorage.getItem("mincal_auto_update")).toBe("off");
    await act(() => vi.advanceTimersByTimeAsync(24 * 3600 * 1000 + 5100));
    expect(invoke).not.toHaveBeenCalled();
    vi.mocked(invoke).mockResolvedValueOnce(null);
    await act(async () => { fireEvent.click(screen.getByText("检查更新")); });
    expect(invoke).toHaveBeenCalledWith("check_update");
    expect(screen.getByText("当前已是最新版本")).toBeTruthy();
  });

  it("自动检查、失败重试、签名确认与跨窗草稿保护", async () => {
    windows();
    vi.useFakeTimers();
    const ipc = vi.mocked(invoke);
    ipc.mockResolvedValueOnce("0.4.1").mockRejectedValueOnce("签名错误")
      .mockResolvedValueOnce("0.4.1").mockResolvedValueOnce(undefined);
    render(<UpdateNotice automatic />);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(ipc).toHaveBeenCalledTimes(1);
    const click = (text:string) => act(async () => { fireEvent.click(screen.getByText(text)); });
    await click("下载");
    expect(ipc).toHaveBeenLastCalledWith("download_update", {version:"0.4.1"});
    expect(screen.getByText("签名错误")).toBeTruthy();
    expect(screen.queryByText("退出并安装")).toBeNull();
    await click("重新检查");
    await click("下载");
    expect(ipc).toHaveBeenCalledTimes(4);
    let editing = true;
    vi.stubGlobal("navigator", {userAgent:"Windows", locks: {
      request: (_:string, options:LockOptions, fn:(value:object | null) => Promise<void>) => {
        expect(options.ifAvailable).toBe(true);
        return fn(editing ? null : {});
      },
    }});
    await click("退出并安装");
    expect(screen.getByText(/请先保存/)).toBeTruthy();
    expect(ipc).toHaveBeenCalledTimes(4);
    editing = false;
    await click("退出并安装");
    expect(ipc).toHaveBeenLastCalledWith("install_update", {version:"0.4.1"});
  });
});
