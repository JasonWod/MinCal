import type { LocalPrefs } from "./prefs";
import type { User } from "./types";

// 与服务端的历史占位值保持一致，真实姓名按原样保留。
const placeholders = new Set(["", "本地用户", "本地账户", "本地账号", "我"]);

export function isPlaceholderName(name?: string | null): boolean {
  return typeof name !== "string" || placeholders.has(name.trim());
}

export function displayNameFor(user: Pick<User, "username" | "display_name">): string {
  return isPlaceholderName(user.display_name)
    ? user.username?.trim() || "我"
    : user.display_name.trim();
}

/** 只借用本机手填的姓名。上次登录留下的署名只用于本机日程。 */
export function registrationDisplayName(prefs: LocalPrefs, username: string): string {
  return prefs.display_name_source === "account" || isPlaceholderName(prefs.display_name)
    ? username.trim()
    : prefs.display_name.trim();
}
