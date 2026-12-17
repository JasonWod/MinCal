// US-007：工作区身份与设置面板的单元测试。
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  generateUuid,
  getWorkspaceId,
  getDeviceLabel,
  setDeviceLabel,
  getTheme,
  setTheme,
  syncIdentityQuery,
} from "../lib/workspace";
import * as api from "../lib/api";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("workspaceId：UUID 生成与持久化", () => {
  it("generateUuid 生成标准 UUID v4", () => {
    expect(generateUuid()).toMatch(UUID_V4);
  });

  it("无 crypto.randomUUID 时用 getRandomValues 兜底，仍为 v4", () => {
    const real = globalThis.crypto;
    vi.stubGlobal("crypto", {
      getRandomValues: real.getRandomValues.bind(real),
    });
    expect(generateUuid()).toMatch(UUID_V4);
  });

  it("首次使用生成并持久化到 localStorage，后续读取稳定", () => {
    const first = getWorkspaceId();
    expect(first).toMatch(UUID_V4);
    const stored = JSON.parse(localStorage.getItem("mincal_workspace") || "{}");
    expect(stored.workspace_id).toBe(first);
    expect(stored.device_label).toMatch(/^设备-[A-Z2-9]{4}$/);
    expect(getWorkspaceId()).toBe(first);
  });

  it("清空 localStorage 后重新生成新的 workspaceId", () => {
    const first = getWorkspaceId();
    localStorage.removeItem("mincal_workspace");
    expect(getWorkspaceId()).not.toBe(first);
  });
});

describe("设备名修改", () => {
  it("修改设备名后 workspaceId 保持不变", () => {
    const id = getWorkspaceId();
    setDeviceLabel("  我的台式机  ");
    expect(getDeviceLabel()).toBe("我的台式机");
    expect(getWorkspaceId()).toBe(id);
  });

  it("空名称回退为原设备名", () => {
    const label = getDeviceLabel();
    setDeviceLabel("   ");
    expect(getDeviceLabel()).toBe(label);
  });
});

describe("主题切换", () => {
  it("setTheme 写入 localStorage 并应用 html data-theme 属性", () => {
    setTheme("dark");
    expect(getTheme()).toBe("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    setTheme("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    setTheme("default");
    expect(document.documentElement.getAttribute("data-theme")).toBe("default");
    expect(JSON.parse(localStorage.getItem("mincal_workspace") || "{}").theme).toBe("default");
  });
});

describe("同步请求携带工作区身份", () => {
  it("api.sync.push 的请求头带 X-Workspace-Id 与 X-Device-Label", async () => {
    const id = getWorkspaceId();
    setDeviceLabel("测试设备");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue({ ok: true, status: 200, json: async () => ({ results: [] }) } as any);
    await api.sync.push([{ op: "create", data: { id: "e1" } }]);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Workspace-Id"]).toBe(id);
    expect(headers["X-Device-Label"]).toBe(encodeURIComponent("测试设备"));
  });

  it("WebSocket 连接串包含 workspace_id 与 device_label", () => {
    const id = getWorkspaceId();
    const query = syncIdentityQuery();
    expect(query).toContain(`workspace_id=${encodeURIComponent(id)}`);
    expect(query).toContain("device_label=");
  });
});