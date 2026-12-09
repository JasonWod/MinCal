import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  getCredential,
  setCredential,
  clearCredentials,
  loadCredentials,
  _resetCredentialCache,
} from "../lib/secureStore";

// secureStore 在 Tauri 环境走 invoke("secure_store")，浏览器环境回退 localStorage。
// 这里两种环境都覆盖：默认（jsdom，无 __TAURI_INTERNALS__）走 localStorage 回退；
// 注入 __TAURI_INTERNALS__ 后走 invoke 路径。
//
// 注意：Tauri v2 的 invoke 实际签名是 invoke(cmd, args, options?)，
// 断言时只匹配前两个参数（用 expect.anything() 忽略第三个）。

const invokeMock = vi.fn();

function enterTauri() {
  (window as any).__TAURI_INTERNALS__ = { invoke: invokeMock };
}

function exitTauri() {
  delete (window as any).__TAURI_INTERNALS__;
}

function invokeCall(cmd: string, args: Record<string, unknown>) {
  // Tauri v2 的 invoke 可能带第三个 options 参数（此处为 undefined），只断言前两个。
  const calls = invokeMock.mock.calls.filter((c) => c[0] === cmd);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.some((c) => JSON.stringify(c[1]) === JSON.stringify(args))).toBe(true);
}

beforeEach(() => {
  exitTauri();
  _resetCredentialCache();
  localStorage.clear();
  invokeMock.mockReset();
});

describe("secureStore：浏览器回退模式", () => {
  it("未加载缓存时从 localStorage 读取", () => {
    localStorage.setItem("mincal_token", "tok-1");
    expect(getCredential("mincal_token")).toBe("tok-1");
  });

  it("setCredential 写入 localStorage", async () => {
    await setCredential("mincal_token", "tok-2");
    expect(localStorage.getItem("mincal_token")).toBe("tok-2");
    expect(getCredential("mincal_token")).toBe("tok-2");
  });

  it("clearCredentials 清除 token 与 user", async () => {
    localStorage.setItem("mincal_token", "tok");
    localStorage.setItem("mincal_user", "usr");
    await clearCredentials();
    expect(localStorage.getItem("mincal_token")).toBeNull();
    expect(localStorage.getItem("mincal_user")).toBeNull();
    expect(getCredential("mincal_token")).toBe("");
  });
});

describe("secureStore：Tauri 安全存储模式", () => {
  it("loadCredentials 从 invoke 加载并缓存", async () => {
    enterTauri();
    invokeMock.mockResolvedValue({ mincal_token: "srv-tok" });
    await loadCredentials();
    invokeCall("secure_store", { op: "load", payload: null });
    expect(getCredential("mincal_token")).toBe("srv-tok");
  });

  it("setCredential 调用 invoke save 并更新缓存", async () => {
    enterTauri();
    invokeMock.mockResolvedValue({ mincal_token: "srv-tok" });
    await loadCredentials(); // 先加载缓存（cacheLoaded=true）
    invokeMock.mockClear();
    invokeMock.mockResolvedValue({ mincal_token: "new-tok" });
    await setCredential("mincal_token", "new-tok");
    invokeCall("secure_store", {
      op: "save",
      payload: { mincal_token: "new-tok" },
    });
    expect(getCredential("mincal_token")).toBe("new-tok");
    expect(localStorage.getItem("mincal_token")).toBeNull();
  });

  it("clearCredentials 调用 invoke clear", async () => {
    enterTauri();
    invokeMock.mockResolvedValue({});
    await clearCredentials();
    invokeCall("secure_store", { op: "clear", payload: null });
    expect(getCredential("mincal_token")).toBe("");
  });

  it("旧版 localStorage 凭据在加载后迁移到安全存储并删除旧键", async () => {
    enterTauri();
    localStorage.setItem("mincal_token", "legacy-tok");
    localStorage.setItem("mincal_user", "legacy-user");
    invokeMock.mockResolvedValue({ mincal_token: "legacy-tok", mincal_user: "legacy-user" });
    await loadCredentials();
    expect(invokeMock).toHaveBeenCalledTimes(2); // load + save
    invokeCall("secure_store", {
      op: "save",
      payload: { mincal_token: "legacy-tok", mincal_user: "legacy-user" },
    });
    expect(localStorage.getItem("mincal_token")).toBeNull();
    expect(localStorage.getItem("mincal_user")).toBeNull();
    expect(getCredential("mincal_token")).toBe("legacy-tok");
  });

  it("invoke 失败时降级为 localStorage，不丢凭据", async () => {
    enterTauri();
    invokeMock.mockRejectedValue(new Error("ipc unavailable"));
    await loadCredentials();
    await setCredential("mincal_token", "fallback-tok");
    expect(localStorage.getItem("mincal_token")).toBe("fallback-tok");
    expect(getCredential("mincal_token")).toBe("fallback-tok");
    exitTauri();
  });
});