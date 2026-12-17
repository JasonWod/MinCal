import { describe, it, expect, vi, afterEach } from "vitest";
import {
  normalizeProbeUrl,
  probeServer,
  describeAuthError,
  describeStatus,
} from "../lib/diagnostics";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** 造一个 Response 形状的桩 */
function okJson(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function failText(text: string, status: number) {
  return {
    ok: false,
    status,
    json: async () => {
      throw new Error("not json");
    },
    text: async () => text,
  };
}

describe("探测地址规整", () => {
  it("空地址直接给出中文提示，不发请求", () => {
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    return probeServer("   ").then((r) => {
      expect(r.ok).toBe(false);
      expect(r.reason).toContain("为空");
      expect(spy).not.toHaveBeenCalled();
    });
  });

  it("漏写协议时自动补 http://", () => {
    expect(normalizeProbeUrl("10.0.0.5:28091").url).toBe("http://10.0.0.5:28091");
  });

  it("去掉结尾斜杠，避免拼出 //health", () => {
    expect(normalizeProbeUrl("https://cal.example.com///").url).toBe("https://cal.example.com");
  });

  it("非 http/https 协议给出中文错误", () => {
    expect(normalizeProbeUrl("ftp://a.com").error).toContain("只支持");
  });

  it("缺少主机名给出中文错误", () => {
    expect(normalizeProbeUrl("http://:28091").error).toContain("主机名");
  });
});

describe("探测成功路径", () => {
  it("健康且数据库可用 → 中文成功摘要", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      okJson({ status: "ok", service: "mincal", database: "up" })
    ));
    const r = await probeServer("http://127.0.0.1:28091");
    expect(r.ok).toBe(true);
    expect(r.reason).toContain("数据库可用");
    expect(r.steps.map((s) => s.name)).toEqual(["地址格式", "服务响应", "数据库"]);
    expect(r.logs.length).toBeGreaterThan(0);
  });

  it("请求打的是 /health 且带超时控制", async () => {
    const spy = vi.fn(async (_url: string, _init?: RequestInit) =>
      okJson({ status: "ok", database: "up" })
    );
    vi.stubGlobal("fetch", spy);
    await probeServer("http://10.0.0.5:28091", 1234);
    expect(spy.mock.calls[0][0]).toBe("http://10.0.0.5:28091/health");
    expect(spy.mock.calls[0][1]?.signal).toBeTruthy();
  });
});

describe("探测失败路径：状态码翻译成中文", () => {
  it("503 且报告 database down → 明确指出数据库不可用", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      failText('{"status":"degraded","database":"down"}', 503)
    ));
    const r = await probeServer("http://x:28091");
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("数据库不可用");
  });

  it("404 → 提示连上的不是 MinCal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => failText("Not Found", 404)));
    const r = await probeServer("http://x:28091");
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("不是 MinCal");
  });

  it("每个失败都留下含状态码的日志", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => failText("boom", 500)));
    const r = await probeServer("http://x:28091");
    expect(r.logs.join("\n")).toContain("HTTP 500");
  });

  it("describeStatus 覆盖常见码", () => {
    expect(describeStatus(401)).toContain("凭据");
    expect(describeStatus(502)).toContain("网关");
    expect(describeStatus(418)).toContain("418");
  });
});

describe("区分“连不上”与“被 CORS 拦”（浏览器自身分不出来）", () => {
  it("普通请求失败但 no-cors 可达 → 判定为 CORS 拦截", async () => {
    const spy = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.mode === "no-cors") return {}; // 不透明响应：说明端口通
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", spy);
    const r = await probeServer("http://10.0.0.5:28091");
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("跨域");
    expect(r.reason).toContain("CORS");
    // 复探确实发生了
    const modes = spy.mock.calls.map((c) => (c[1] as RequestInit)?.mode);
    expect(modes).toContain("no-cors");
    expect(r.logs.join("\n")).toContain("CORS 策略拦截");
  });

  it("普通与 no-cors 都失败 → 判定为网络层不可达", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    const r = await probeServer("http://10.0.0.5:28091");
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("连不上服务器");
    expect(r.steps.some((s) => s.name === "跨域策略")).toBe(false);
  });

  it("超时给出 AbortError 的中文化结论", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      const e = new Error("aborted");
      e.name = "AbortError";
      throw e;
    }));
    const r = await probeServer("http://10.0.0.5:28091", 5000);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("超时");
    expect(r.logs.join("\n")).toContain("5000ms");
  });
});

describe("登录/注册失败的中文原因", () => {
  it("401 凭据错误", () => {
    expect(describeAuthError(new Error('API 401: {"detail":"Invalid credentials"}')))
      .toBe("用户名或密码不正确，请重新输入");
  });

  it("401 账号不存在 → 提示去注册", () => {
    expect(describeAuthError(new Error("API 401: User not found"))).toContain("账号不存在");
  });

  it("400 用户名已占用 → 提示换名或改登录", () => {
    expect(describeAuthError(new Error("API 400: Username already exists"))).toContain("已被占用");
  });

  it("5xx 走状态码翻译", () => {
    expect(describeAuthError(new Error("API 502: bad gateway"))).toContain("网关");
  });

  it("裸 Failed to fetch 也翻成人话", () => {
    expect(describeAuthError(new TypeError("Failed to fetch"))).toContain("连不上服务器");
  });

  it("未知错误保留原文，不吞掉真实信息", () => {
    expect(describeAuthError(new Error("某种没见过的错"))).toBe("某种没见过的错");
  });

  it("完全空错误回退到兜底文案", () => {
    expect(describeAuthError(null, "兜底")).toBe("兜底");
  });
});