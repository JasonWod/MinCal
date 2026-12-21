// 工作区身份与本机偏好（US-007）。
//
// workspaceId / deviceLabel / theme 都是「本设备」的属性，不是日程内容，
// 因此只持久化到 localStorage，不进同步队列（同步队列只装日历事件变更，
// 这类设备偏好没有跨设备合并语义，写进去反而会造成冲突噪音）。

export type ThemeChoice = "default" | "light" | "dark";
export type MaterialChoice = "auto" | "glass" | "solid";
export interface Appearance {
  theme: ThemeChoice;
  material: MaterialChoice;
  reduceMotion: boolean;
}

interface WorkspacePrefs extends Appearance {
  workspace_id: string;
  device_label: string;
}

const KEY = "mincal_workspace";
const THEMES: ThemeChoice[] = ["default", "light", "dark"];

/** 生成 UUID v4；无 crypto.randomUUID 的环境（部分旧 jsdom）用 getRandomValues 兜底。 */
export function generateUuid(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes);
  } else {
    // 极端环境（无 WebCrypto）：退化为 Math.random，仅保证测试可运行。
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function randomSuffix(len = 4): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

function load(): WorkspacePrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<WorkspacePrefs>;
      if (p.workspace_id && p.device_label) {
        return {
          workspace_id: p.workspace_id,
          device_label: p.device_label,
          material: p.material === "solid" || p.material === "glass" ? p.material : "auto",
          reduceMotion: p.reduceMotion === true,
          theme: THEMES.includes(p.theme as ThemeChoice) ? (p.theme as ThemeChoice) : "default",
        };
      }
    }
  } catch {
    /* 损坏的偏好按首次启动处理 */
  }
  const prefs: WorkspacePrefs = {
    workspace_id: generateUuid(),
    device_label: `设备-${randomSuffix()}`,
    theme: "default",
    material: "auto",
    reduceMotion: false,
  };
  save(prefs);
  return prefs;
}

function save(prefs: WorkspacePrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    /* 存储不可用时仅本次会话内存生效 */
  }
}

export function getWorkspaceId(): string {
  return load().workspace_id;
}

export function getDeviceLabel(): string {
  return load().device_label;
}

export function setDeviceLabel(label: string): string {
  const next = label.trim() || load().device_label;
  save({ ...load(), device_label: next });
  return next;
}

export function getTheme(): ThemeChoice {
  return load().theme;
}

export function getAppearance(): Appearance {
  const { theme, material, reduceMotion } = load();
  return { theme, material, reduceMotion };
}

function applyAppearance({ theme, material, reduceMotion }: Appearance) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.classList.toggle("dark", theme === "dark" ||
    (theme === "default" && window.matchMedia?.("(prefers-color-scheme: dark)").matches));
  root.dataset.material = material;
  root.dataset.motion = reduceMotion ? "reduced" : "system";
}

export function setAppearance(value: Partial<Appearance>) {
  const next = { ...load(), ...value };
  save(next);
  applyAppearance(next);
}

export function setTheme(theme: ThemeChoice): void {
  setAppearance({ theme });
}

export function observeAppearance(onChange?: (appearance: Appearance) => void) {
  const scheme = window.matchMedia?.("(prefers-color-scheme: dark)");
  const refresh = () => {
    const appearance = getAppearance();
    applyAppearance(appearance);
    onChange?.(appearance);
  };
  const storage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) refresh();
  };
  refresh();
  scheme?.addEventListener("change", refresh);
  window.addEventListener("storage", storage);
  return () => {
    scheme?.removeEventListener("change", refresh);
    window.removeEventListener("storage", storage);
  };
}

/** eventStore 建立 WebSocket 同步连接时附加的身份参数。 */
export function syncIdentityQuery(): string {
  return `workspace_id=${encodeURIComponent(getWorkspaceId())}&device_label=${encodeURIComponent(getDeviceLabel())}`;
}
