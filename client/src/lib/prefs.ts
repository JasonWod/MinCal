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
      // 关键：这里不再把 id 强行覆盖回 "local"。
      // 登录成功后 prefs 存的是服务端账号 id，主窗口与托盘窗口因此
      // 一开始就能算出同一个 selfId，不会各自漂回占位身份。
      return {
        ...DEFAULTS,
        ...p,
        id: String(p.id ?? DEFAULTS.id).trim() || DEFAULTS.id,
        color: migrateColor(p.color ?? DEFAULTS.color),
      };
    }
  } catch {
    /* ignore corrupt prefs */
  }
  return { ...DEFAULTS };
}

export function savePrefs(partial: Partial<LocalPrefs>): LocalPrefs {
  const next = { ...getPrefs(), ...partial };
  // 空 id 一律退回占位身份，避免出现 null owner。
  next.id = String(next.id ?? "").trim() || LOCAL_ID;
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}

/** 登录成功后把服务端账号固化为本地身份（唯一来源）。 */
export function bindIdentity(user: {
  id: string;
  display_name?: string | null;
  color?: string | null;
  timezone?: string | null;
}): LocalPrefs {
  return savePrefs({
    id: String(user.id),
    display_name: user.display_name ?? "",
    color: user.color ?? MIGRATED_COLOR,
    timezone: user.timezone ?? DEFAULTS.timezone,
  });
}

/** 本机是否已经绑定过服务端账号（而非占位身份）。 */
export function boundIdentityId(): string | null {
  const id = getPrefs().id;
  return id && id !== LOCAL_ID ? id : null;
}

/** 历史遗留的占位 owner，登录后需要重新绑回真实账号。 */
export const PLACEHOLDER_OWNER_IDS = [LOCAL_ID, "unknown", ""];
