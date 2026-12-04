// 身份色与“这条日程属于谁”的统一解析。
//
// 设计依据：Caldera 设计系统（Ember #FC5000 / Plasma Violet #524AE9 /
// Sulfur #F5F28E + 石灰华中性色）。
//
// 为什么需要这个模块（用户上报的核心协同问题）：
// 旧代码在 TrayPopup/EventItem.tsx 与 Calendar/index.tsx 各自维护一份
// COLOR_MAP，且颜色取自「事件自身的 color」而不是「所有者的身份色」。
// 于是别人看到日程时，既不知道是谁的，也无法用颜色一眼区分人。
// 现在统一：颜色优先跟“人”走，事件自带的 color 只作为所有者的显式覆盖。

import type { EventItem, User } from "./types";
import type { LocalPrefs } from "./prefs";

export interface IdentityColor {
  key: string;
  label: string;
  hex: string;
  /** 该色块上的可读前景色（WCAG 对比度择优） */
  fg: string;
}

export const OBSIDIAN = "#070607";
export const CHALK = "#FFFFFF";

/**
 * 身份色板。色相严格限制在 Caldera 已批准的 熔橙 / 紫水晶 / 硫黄 +
 * 中性色家族内，不引入新色相；但日历需要区分多人，因此提供 7 档，
 * 这是「功能性数据配色」而非品牌装饰色的取舍。
 */
export const IDENTITY_COLORS: IdentityColor[] = [
  { key: "ember", label: "熔橙", hex: "#FC5000", fg: CHALK },
  { key: "plasma", label: "紫晶", hex: "#524AE9", fg: CHALK },
  { key: "sulfur", label: "硫黄", hex: "#F5F28E", fg: OBSIDIAN },
  { key: "charred", label: "焦炭", hex: "#2E2A2B", fg: CHALK },
  { key: "pumice", label: "浮石", hex: "#C9C7C2", fg: OBSIDIAN },
  { key: "deep-ember", label: "深熔", hex: "#A93400", fg: CHALK },
  { key: "plasma-light", label: "浅紫晶", hex: "#8A84F2", fg: OBSIDIAN },
];

/** 未知归属时的中性占位色（不得与任何真实身份色冲突） */
export const UNKNOWN_COLOR = "#C9C7C2";

/**
 * 旧数据兼容：历史事件把颜色存成了名字（blue/green/...），
 * 这里把旧名字与新 key 一并映射到 hex，避免历史日程失去颜色。
 */
const NAME_TO_HEX: Record<string, string> = {
  // 新身份色 key
  ember: "#FC5000",
  plasma: "#524AE9",
  sulfur: "#F5F28E",
  charred: "#2E2A2B",
  pumice: "#C9C7C2",
  "deep-ember": "#A93400",
  "plasma-light": "#8A84F2",
  // 已废弃的 macOS 风格旧名字（历史数据仍要能读出来）
  blue: "#524AE9",
  green: "#A93400",
  orange: "#FC5000",
  purple: "#8A84F2",
  red: "#2E2A2B",
  pink: "#F5F28E",
};

const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export function isHexColor(value: unknown): boolean {
  return typeof value === "string" && HEX_RE.test(value.trim());
}

/** 任意颜色写法（hex / 新旧名字）→ hex；无法识别时返回 fallback */
export function resolveColor(value: unknown, fallback: string = UNKNOWN_COLOR): string {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  if (!v) return fallback;
  if (HEX_RE.test(v)) return v;
  return NAME_TO_HEX[v.toLowerCase()] ?? fallback;
}

function srgbChannel(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** 相对亮度（WCAG 2.1）。用于决定色块上用深色还是浅色文字 */
export function relativeLuminance(hex: string): number {
  let h = (hex || "").trim().replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  if (h.length !== 6) return 0.5;
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  if ([r, g, b].some((n) => isNaN(n))) return 0.5;
  return 0.2126 * srgbChannel(r) + 0.7152 * srgbChannel(g) + 0.0722 * srgbChannel(b);
}

/** WCAG 2.1 对比度（1..21）。注意：与“谁更亮”无关，函数内部排序 */
export function contrastRatio(hexA: string, hexB: string): number {
  const a = relativeLuminance(hexA);
  const b = relativeLuminance(hexB);
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * 在给定背景色上选择可读前景色（取对比度更高的一个）。
 *
 * 说明：这是“任意 hex”兜底用的纯计算。色板内的前景色由设计意图显式指定，
 * 因为 Caldera 要求熔橙上沿用白字（3.34:1，满足大字/粗体 AA ≥3:1），
 * 而纯对比度计算会给出黑字。两者取舍见 IDENTITY_COLORS 与 styles 测试。
 */
export function contrastText(bgHex: string): string {
  return contrastRatio(bgHex, CHALK) >= contrastRatio(bgHex, OBSIDIAN) ? CHALK : OBSIDIAN;
}

/** 取身份色板条目；hex 命中色板则返回其预设 fg，否则按亮度计算 */
export function identityOf(hex: string): { hex: string; fg: string } {
  const normalized = (hex || "").toUpperCase();
  const hit = IDENTITY_COLORS.find((c) => c.hex.toUpperCase() === normalized);
  if (hit) return { hex: hit.hex, fg: hit.fg };
  const resolved = resolveColor(hex, UNKNOWN_COLOR);
  return { hex: resolved, fg: contrastText(resolved) };
}

export interface OwnerInfo {
  id: string;
  name: string;
  color: string;
  fg: string;
  isSelf: boolean;
  /** 目录里是否查得到此人（查不到时名字为“未知同事”） */
  known: boolean;
}

export interface OwnerContext {
  users: User[];
  selfId: string;
  localUser: Pick<LocalPrefs, "id" | "display_name" | "color">;
}

/**
 * 解析一条事件的归属：返回该显示的名字与应使用的身份色。
 *
 * 规则：
 *  - 自己的事件 → 用本地身份色（即使离线也能正确显示）
 *  - 他人的事件 → 用其在目录中的身份色
 *  - 目录查不到（新同事尚未同步）→ “未知同事” + 中性色，仍不丢失归属
 *  - 事件自带 color 视为所有者的显式覆盖，优先于其默认身份色
 */
export function resolveOwner(
  event: Pick<EventItem, "owner_id" | "owner_display_name">,
  ctx: OwnerContext
): OwnerInfo {
  const ownerId = event.owner_id || "";
  const isSelf = !ownerId || ownerId === "unknown" || ownerId === ctx.selfId;

  if (isSelf) {
    const hex = resolveColor(ctx.localUser.color, IDENTITY_COLORS[0].hex);
    return {
      id: ctx.selfId,
      name: ctx.localUser.display_name || "我",
      color: hex,
      fg: contrastText(hex),
      isSelf: true,
      known: true,
    };
  }

  const found = ctx.users.find((u) => String(u.id) === String(ownerId));
  if (!found) {
    // 全员目录还没拉到（离线、首次启动、同事刚加入尚未同步）时，
    // 退回服务端随事件下发的可信署名，避免满屏“未知同事”。
    return {
      id: ownerId,
      name: event.owner_display_name || "未知同事",
      color: UNKNOWN_COLOR,
      fg: contrastText(UNKNOWN_COLOR),
      isSelf: false,
      known: !!(event.owner_display_name && event.owner_display_name.trim()),
    };
  }
  const hex = resolveColor(found.color, UNKNOWN_COLOR);
  return {
    id: String(found.id),
    name: found.display_name || found.username || "未知同事",
    color: hex,
    fg: contrastText(hex),
    isSelf: false,
    known: true,
  };
}

/**
 * 事件最终使用的颜色：颜色跟“人”走。
 *
 * 注意 busy 事件：服务端掩码会把 color 清成 null，但 owner_id 保留，
 * 因此“别人忙碌”依然能用该人的身份色显示——这正是协同需要的“一眼是谁”。
 */
export function eventDisplayColor(
  event: Pick<EventItem, "owner_id" | "color">,
  ctx: OwnerContext
): string {
  const owner = resolveOwner(event, ctx);
  // 他人 busy 事件被掩码（color 为空）→ 落到 owner.color
  if (event.color) return resolveColor(event.color, owner.color);
  return owner.color;
}

/** 列表/日历里的一行归属文案：自己显示“我”，他人显示姓名 */
export function ownerLabel(event: Pick<EventItem, "owner_id">, ctx: OwnerContext): string {
  const o = resolveOwner(event, ctx);
  return o.isSelf ? "我" : o.name;
}
