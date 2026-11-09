// Local identity & preferences, persisted in localStorage.
// In local-first mode every device has a "self" that exists without any
// server. When the user later connects to a server and logs in, the server
// identity layers on top but the local one is always there as a fallback.

export interface LocalPrefs {
  /** Stable local identity. Server sync maps this to the real account id. */
  id: string;
  display_name: string;
  timezone: string;
  color: string;
}

const KEY = "mincal_prefs";
const LOCAL_ID = "local";

/** 旧 macOS 风格的默认身份色，已不在 Caldera 色板中 */
const LEGACY_DEFAULT_COLORS = ["#4f46e5", "#5e5ce6"];
const MIGRATED_COLOR = "#FC5000"; // ember

const DEFAULTS: LocalPrefs = {
  id: LOCAL_ID,
  display_name: "本地用户",
  timezone: "Asia/Shanghai",
  color: MIGRATED_COLOR,
};

/**
 * 把历史遗留的默认靛蓝迁到熔橙。
 * 只迁移“当初的默认值”，用户自己挑过的其它颜色一律保留。
 */
function migrateColor(color: unknown): string {
  const c = String(color ?? "").trim().toLowerCase();
  if (!c || LEGACY_DEFAULT_COLORS.includes(c)) return MIGRATED_COLOR;
  return String(color);
}

export function getPrefs(): LocalPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const p = JSON.parse(raw);
      return { ...DEFAULTS, ...p, id: LOCAL_ID, color: migrateColor(p.color ?? DEFAULTS.color) };
    }
  } catch {
    /* ignore corrupt prefs */
  }
  return { ...DEFAULTS };
}

export function savePrefs(partial: Partial<LocalPrefs>): LocalPrefs {
  const next = { ...getPrefs(), ...partial, id: LOCAL_ID };
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage full / unavailable — keep in-memory only */
  }
  return next;
}
