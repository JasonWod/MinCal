import { isPlaceholderName } from "./identity";

// Local identity & preferences, persisted in localStorage.
// In local-first mode every device has a "self" that exists without any
// server. When the user later connects to a server and logs in, the server
// identity layers on top but the local one is always there as a fallback.

export interface LocalPrefs {
  /** Stable local identity. Server sync maps this to the real account id. */
  id: string;
  display_name: string;
  display_name_source?: "local" | "account";
  timezone: string;
  color: string;
}

export const PREFS_KEY = "mincal_prefs";
const LOCAL_ID = "local";

const DEFAULTS: LocalPrefs = {
  id: LOCAL_ID,
  display_name: "我",
  timezone: "Asia/Shanghai",
  color: "#4F46E5",
};

export function getPrefs(): LocalPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      const display_name = isPlaceholderName(p.display_name) ? DEFAULTS.display_name : p.display_name.trim();
      return { ...DEFAULTS, ...p, display_name, id: LOCAL_ID };
    }
  } catch {
    /* ignore corrupt prefs */
  }
  return { ...DEFAULTS };
}

export function savePrefs(partial: Partial<LocalPrefs>): LocalPrefs {
  const current = getPrefs();
  const next = { ...current, ...partial, id: LOCAL_ID };
  next.display_name = isPlaceholderName(next.display_name) ? DEFAULTS.display_name : next.display_name.trim();
  if (next.display_name !== current.display_name && !partial.display_name_source) {
    next.display_name_source = "local";
  }
  localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  return next;
}
