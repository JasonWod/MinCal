// 服务器连接诊断：把浏览器/WebView 里语焉不详的 fetch 失败，
// 翻译成“哪儿不对、怎么办”的中文结论，并留下可复制排障的逐条日志。
//
// 为什么需要它：浏览器出于安全，把“连不上”“被 CORS 拦”“DNS 失败”
// 统统收敛成一个 `TypeError: Failed to fetch`，光看它无法下手。
// 这里用一次 no-cors 复探把它们区分开。

export interface ProbeStep {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ProbeReport {
  ok: boolean;
  /** 一句话中文结论：失败时是原因，成功时是摘要 */
  reason: string;
  steps: ProbeStep[];
  /** 逐条日志，含原始错误串，便于贴给别人排障 */
  logs: string[];
  server: string;
  testedAt: string;
}

/** HTTP 状态码 → 中文含义（面向本项目的 MinCal 服务） */
export function describeStatus(status: number): string {
  switch (status) {
    case 400:
      return "请求被服务器拒绝（请求格式或参数有误）";
    case 401:
      return "需要登录凭据：用户名或密码不正确，或令牌已失效";
    case 403:
      return "被拒绝访问：可能被反向代理、网关或防火墙拦截";
    case 404:
      return "接口不存在：连上的很可能不是 MinCal 服务（端口指向了别的应用）";
    case 405:
      return "方法不被允许：该地址不是 MinCal 的接口";
    case 408:
      return "请求超时：服务器响应太慢";
    case 413:
      return "请求体过大：同步数据超出服务器限制";
    case 422:
      return "数据校验未通过：请检查填写的内容";
    case 429:
      return "请求过于频繁：被服务器限流，请稍后再试";
    case 500:
      return "服务器内部错误：请查看服务端日志";
    case 502:
      return "网关错误：反向代理后面的 MinCal 服务没有起来";
    case 503:
      return "服务不可用：进程在但尚未就绪（常见于数据库未启动）";
    case 504:
      return "网关超时：反向代理等不到后面的服务";
    default:
      return `服务器返回异常状态码 ${status}`;
  }
}

function fmtTime(d: Date): string {
  return d.toTimeString().slice(0, 8);
}

/** 规整探测地址：漏协议时补 http://，并去掉结尾斜杠。 */
export function normalizeProbeUrl(raw: string): { url: string; error?: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { url: "", error: "服务器地址为空，请先填写" };
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    // 注意：形如 http://:28091 会在解析阶段就抛异常，走不到后面的 hostname 判空，
    // 所以这里先按“缺主机名”这类形态单独识别，给出更准的中文提示。
    if (/^https?:\/\/(:|$)/.test(candidate)) {
      return { url: candidate, error: "地址缺少主机名或 IP" };
    }
    return {
      url: candidate,
      error: "地址格式无法识别，请输入形如 http://192.168.1.10:28091 的地址",
    };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      url: candidate,
      error: `只支持 http:// 或 https://，当前是 ${parsed.protocol.replace(":", "")}://`,
    };
  }
  if (!parsed.hostname) return { url: candidate, error: "地址缺少主机名或 IP" };
  return { url: candidate.replace(/\/+$/, "") };
}

/**
 * 用 no-cors 复探：能拿到（哪怕空味的）响应，说明主机端口是通的，
 * 只是普通请求被 CORS 策略挡住了。这是浏览器里唯一区分二者的办法。
 */
async function reachableWithoutCors(url: string, signal: AbortSignal): Promise<boolean> {
  try {
    await fetch(url, { method: "GET", mode: "no-cors", signal });
    return true;
  } catch {
    return false;
  }
}

/**
 * 探测 MinCal 服务器：地址 → 连通 → 服务身份 → 数据库。
 * 不抛异常，一切失败都以 ProbeReport 返回（含中文 reason 与逐条 logs）。
 */
export async function probeServer(rawUrl: string, timeoutMs = 8000): Promise<ProbeReport> {
  const steps: ProbeStep[] = [];
  const logs: string[] = [];
  const t0 = new Date();
  const addLog = (m: string) => logs.push(`[${fmtTime(new Date())}] ${m}`);
  const finish = (ok: boolean, reason: string): ProbeReport => ({
    ok,
    reason,
    steps,
    logs,
    server: url,
    testedAt: t0.toISOString(),
  });

  // --- 1. 地址格式 ---
  const { url, error: fmtError } = normalizeProbeUrl(rawUrl);
  if (fmtError) {
    addLog(`地址校验失败: ${fmtError}（输入: ${rawUrl || "<空>"}）`);
    steps.push({ name: "地址格式", ok: false, detail: fmtError });
    return { ok: false, reason: fmtError, steps, logs, server: url || String(rawUrl || ""), testedAt: t0.toISOString() };
  }
  steps.push({ name: "地址格式", ok: true, detail: url });
  addLog(`开始探测: ${url}/health（超时 ${timeoutMs}ms）`);

  // --- 2. 请求 /health ---
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}/health`, { method: "GET", signal: ctrl.signal });
    clearTimeout(timer);
    addLog(`收到响应: HTTP ${res.status}`);

    if (res.ok) {
      let body: Record<string, unknown> | null = null;
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {
        addLog("响应体不是合法 JSON，跳过服务身份校验");
      }
      steps.push({
        name: "服务响应",
        ok: true,
        detail: `HTTP ${res.status}${body?.service ? ` · ${String(body.service)}` : ""}`,
      });
      const db = body ? String(body.database ?? "") : "";
      if (db === "down") {
        steps.push({ name: "数据库", ok: false, detail: "服务器进程在运行，但连不上数据库" });
        return finish(false, "服务器已启动，但数据库不可用：请检查服务端数据库配置与启动状态");
      }
      steps.push({
        name: "数据库",
        ok: true,
        detail: db === "up" ? "已就绪" : "健康检查通过（未回报数据库状态）",
      });
      return finish(true, db === "up" ? "服务器连接正常，数据库可用" : "服务器连接正常");
    }

    const text = await res.text().catch(() => "");
    addLog(`响应异常: HTTP ${res.status} ${text.slice(0, 200)}`);
    let dbDown = false;
    try {
      const body = JSON.parse(text) as Record<string, unknown>;
      dbDown = String(body.database ?? "") === "down";
    } catch {
      /* 非 JSON 响应，按通用状态码处理 */
    }
    steps.push({
      name: "服务响应",
      ok: false,
      detail: `HTTP ${res.status} · ${dbDown ? "服务降级" : describeStatus(res.status)}`,
    });
    // 数据库不可用是比 503 更有用的结论，优先播报它
    if (dbDown) {
      steps.push({ name: "数据库", ok: false, detail: "服务器明确报告连不上数据库" });
      return finish(false, "服务器已启动，但数据库不可用：请检查服务端数据库配置与启动状态");
    }
    return finish(false, describeStatus(res.status));
  } catch (err) {
    clearTimeout(timer);
    if ((err as Error)?.name === "AbortError") {
      addLog(`探测超时（>${timeoutMs}ms），已中断`);
      steps.push({ name: "网络连通", ok: false, detail: `等待超过 ${timeoutMs}ms 无响应` });
      return finish(
        false,
        "连接超时：服务器迟迟不响应，请确认服务已启动、防火墙未拦截，或稍后重试"
      );
    }

    // 普通请求失败：用 no-cors 复探区分“连不上”与“被 CORS 拦”
    addLog(`普通请求失败: ${(err as Error)?.name}: ${(err as Error)?.message ?? err}`);
    const alive = await reachableWithoutCors(`${url}/health`, new AbortController().signal);
    if (alive) {
      steps.push({ name: "网络连通", ok: true, detail: "主机与端口可达（no-cors 复探通过）" });
      const reason =
        "跨域（CORS）被拦截：服务器连得上，但它没把本窗口的来源加入允许列表。" +
        "请在服务端环境变量 CORS_ORIGINS 中显式列出本窗口来源（逗号分隔，勿用 * 配合凭证）";
      addLog("no-cors 复探成功 → 判定为 CORS 策略拦截，而非网络不通");
      steps.push({ name: "跨域策略", ok: false, detail: reason });
      return finish(false, reason);
    }
    steps.push({ name: "网络连通", ok: false, detail: "无法建立连接" });
    addLog("no-cors 复探同样失败 → 判定为网络层不可达");
    return finish(
      false,
      "连不上服务器：请确认地址与端口无误、MinCal 服务已启动、本机与服务器网络互通且未被防火墙拦截"
    );
  }
}

/**
 * 登录 / 注册失败的中文原因：把后端英文 detail 映射成人话。
 * 未命中时保留原文，避免把真实信息吞掉。
 */
export function describeAuthError(err: unknown, fallback = "连接失败，请检查地址与网络"): string {
  const raw = String((err as Error)?.message ?? err ?? "");
  const lower = raw.toLowerCase();
  const m = raw.match(/API\s+(\d{3})/);
  const status = m ? Number(m[1]) : 0;
  const detail = raw.replace(/^API\s+\d+:\s*/, "").slice(0, 120);

  if (status === 401) {
    if (lower.includes("not found")) return "账号不存在：请确认用户名，或切换为“注册”先创建账号";
    return "用户名或密码不正确，请重新输入";
  }
  if (status === 400 || status === 409) {
    if (lower.includes("already exists")) return "该用户名已被占用，请换一个，或切换为“登录”";
    if (lower.includes("password")) return "密码不符合服务端要求（通常至少 8 位）";
    return `请求被服务器拒绝：${detail}`;
  }
  if (status === 422) return `填写的内容未通过校验：${detail}`;
  if (status === 429) return "操作过于频繁，请稍后再试";
  if (status >= 500) return describeStatus(status);
  if (/failed to fetch|networkerror|load failed|network request failed|err_connection/i.test(lower)) {
    return "连不上服务器：请确认地址与端口正确、服务已启动（可用“测试连接”查看具体原因）";
  }
  if (/abort|timeout/i.test(lower)) return "请求超时：请稍后重试";
  return raw || fallback;
}
