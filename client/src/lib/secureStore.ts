// 敏感凭据的安全存储（v0.2.0 任务 1）。
//
// 背景：JWT token 之前明文放在 localStorage，WebView2 环境下同机进程可读。
// 现在改由 Rust 侧的 secure_store 模块写入 %APPDATA%\MinCal\credentials.json，
// 文件 ACL 限定当前用户（Windows 默认继承即满足），前端只通过 invoke 读写。
//
// 降级策略：不在 Tauri 环境（vite dev 直接开浏览器）或 invoke 失败时，
// 回退到 localStorage，保证开发体验与测试不受影响。
//
// 注意：api.ts 的 getToken()/setToken() 是同步接口（WebSocket 连接、请求头
// 都要立即用到），因此这里维护一个模块级缓存作为同步读取来源；
// 缓存由 loadCredentials() 在启动时从安全存储填充。

const TOKEN_KEY = "mincal_token";
const USER_KEY = "mincal_user";

let cache: Record<string, string> = {};
let cacheLoaded = false;

function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function invokeStore(op: "save" | "load" | "clear", payload?: Record<string, string>): Promise<Record<string, string> | null> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    // Tauri v2 的 invoke 只接受 (cmd, args) 两个参数；多传会被序列化成多余键。
    return (await invoke("secure_store", { op, payload: payload ?? null })) as Record<string, string>;
  } catch (err) {
    console.warn(`[MinCal] secure_store ${op} failed, falling back to localStorage:`, err);
    return null;
  }
}

/**
 * 启动时调用：把安全存储（或降级时的 localStorage）加载进内存缓存，
 * 并执行旧版 localStorage 凭据的一次性迁移。
 */
export async function loadCredentials(): Promise<void> {
  if (inTauri()) {
    const all = await invokeStore("load");
    cache = all ?? {};
    cacheLoaded = true;
    await migrateLegacyCredentials();
  } else {
    cache = {
      [TOKEN_KEY]: safeGet(TOKEN_KEY),
      [USER_KEY]: safeGet(USER_KEY),
    };
    cacheLoaded = true;
  }
}

function safeGet(key: string): string {
  try {
    return localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

/** 同步读取凭据（依赖 loadCredentials 已完成的缓存；未加载时回退 localStorage）。 */
export function getCredential(key: string): string {
  if (cacheLoaded) return cache[key] ?? "";
  return safeGet(key);
}

/** 写入凭据字段：Tauri 环境写安全存储，否则回退 localStorage；同时更新缓存。 */
export async function setCredential(key: string, value: string): Promise<void> {
  cache[key] = value;
  if (inTauri()) {
    const ok = await invokeStore("save", { [key]: value });
    if (ok) return; // 安全存储写入成功
    // invoke 失败：降级写 localStorage，不丢凭据
  }
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 存储不可用时仅内存生效 */
  }
}

/** 清除全部凭据（token + user）。 */
export async function clearCredentials(): Promise<void> {
  cache = {};
  if (inTauri()) {
    const ok = await invokeStore("clear");
    if (ok) return;
  }
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * 一次性迁移：把旧版本写在 localStorage 里的 token/user 搬进安全存储并删除旧键。
 * 只在 Tauri 环境执行；幂等（键不存在时什么都不做）。
 */
async function migrateLegacyCredentials(): Promise<void> {
  const legacyToken = safeGet(TOKEN_KEY);
  const legacyUser = safeGet(USER_KEY);
  if (!legacyToken && !legacyUser) return;
  const payload: Record<string, string> = {};
  if (legacyToken) payload[TOKEN_KEY] = legacyToken;
  if (legacyUser) payload[USER_KEY] = legacyUser;
  const ok = await invokeStore("save", payload);
  if (ok) {
    try {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
    } catch {
      /* ignore */
    }
  }
}

/** 测试辅助：重置内存缓存，使下一次 getCredential 回到未加载状态。 */
export function _resetCredentialCache(): void {
  cache = {};
  cacheLoaded = false;
}