import { describe, it, expect } from "vitest";
import {
  IDENTITY_COLORS,
  UNKNOWN_COLOR,
  OBSIDIAN,
  CHALK,
  resolveColor,
  isHexColor,
  relativeLuminance,
  contrastText,
  contrastRatio,
  identityOf,
  resolveOwner,
  eventDisplayColor,
  ownerLabel,
  type OwnerContext,
} from "../lib/identity";
import type { User } from "../lib/types";

const alice: User = {
  id: "11111111-1111-4111-8111-111111111111",
  username: "alice",
  display_name: "爱丽丝",
  timezone: "Asia/Shanghai",
  color: "#FC5000",
};

const bob: User = {
  id: "22222222-2222-4222-8222-222222222222",
  username: "bob",
  display_name: "鲍勃",
  timezone: "Asia/Shanghai",
  color: "#524AE9",
};

const ctx: OwnerContext = {
  users: [alice, bob],
  selfId: alice.id,
  localUser: { id: alice.id, display_name: "爱丽丝", color: "#FC5000" },
};

describe("identity: 色板本身", () => {
  it("每个身份色都是合法 6 位 hex 且互不重复", () => {
    const seen = new Set<string>();
    for (const c of IDENTITY_COLORS) {
      expect(c.hex).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(seen.has(c.hex.toUpperCase())).toBe(false);
      seen.add(c.hex.toUpperCase());
    }
    expect(IDENTITY_COLORS.length).toBeGreaterThanOrEqual(6);
  });

  it("色板每个条目的前景色都达到 WCAG 大字 AA（≥3:1），避免文字糊掉", () => {
    for (const c of IDENTITY_COLORS) {
      expect(contrastRatio(c.hex, c.fg)).toBeGreaterThanOrEqual(3.0);
    }
  });

  it("浅色硫黄/浮石上必须用黑字，熔橙沿用设计系统白字", () => {
    expect(contrastText("#F5F28E")).toBe(OBSIDIAN);
    expect(IDENTITY_COLORS.find((c) => c.key === "sulfur")!.fg).toBe(OBSIDIAN);
    // 熔橙：设计意图为白字（3.34:1，大字 AA 达标）；此处锁定而非静默漂移
    const ember = IDENTITY_COLORS.find((c) => c.key === "ember")!;
    expect(ember.fg).toBe(CHALK);
    expect(contrastRatio(ember.hex, CHALK)).toBeGreaterThanOrEqual(3.0);
  });

  it("contrastText 取对比度更高的一侧", () => {
    expect(contrastText("#2E2A2B")).toBe(CHALK);
    expect(contrastText("#C9C7C2")).toBe(OBSIDIAN);
    expect(contrastRatio("#000000", "#FFFFFF")).toBeCloseTo(21, 0);
  });

  it("relativeLuminance: 黑 < 白", () => {
    expect(relativeLuminance("#000000")).toBeCloseTo(0, 2);
    expect(relativeLuminance("#FFFFFF")).toBeCloseTo(1, 2);
  });
});

describe("identity: resolveColor 向后兼容", () => {
  it("hex 原样透传", () => {
    expect(resolveColor("#A93400")).toBe("#A93400");
    expect(isHexColor("#abc")).toBe(true);
    expect(isHexColor("blue")).toBe(false);
  });

  it("旧名字（blue/green/...）仍能解析，历史日程不会失去颜色", () => {
    for (const legacy of ["blue", "green", "orange", "purple", "red", "pink"]) {
      expect(resolveColor(legacy)).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(resolveColor(legacy)).not.toBe(UNKNOWN_COLOR);
    }
  });

  it("新 key 也能解析；无法识别时回落到中性色", () => {
    expect(resolveColor("ember")).toBe("#FC5000");
    expect(resolveColor("plasma-light")).toBe("#8A84F2");
    expect(resolveColor("nonsense", "#123456")).toBe("#123456");
    expect(resolveColor(null)).toBe(UNKNOWN_COLOR);
    expect(resolveColor(undefined)).toBe(UNKNOWN_COLOR);
  });

  it("identityOf 命中色板时给出预设 fg", () => {
    expect(identityOf("#f5f28e")).toEqual({ hex: "#F5F28E", fg: OBSIDIAN });
    expect(identityOf("#FC5000").fg).toBe(CHALK);
  });
});

describe("identity: resolveOwner 归属解析", () => {
  it("自己的事件标记 isSelf 并使用本地身份色", () => {
    const o = resolveOwner({ owner_id: alice.id }, ctx);
    expect(o.isSelf).toBe(true);
    expect(o.color).toBe("#FC5000");
  });

  it("owner_id 缺失/unknown 视为自己的（单机模式语义，与 isOwnerOf 一致）", () => {
    expect(resolveOwner({ owner_id: "" }, ctx).isSelf).toBe(true);
    expect(resolveOwner({ owner_id: "unknown" }, ctx).isSelf).toBe(true);
  });

  it("他人事件取其目录中的身份色与姓名", () => {
    const o = resolveOwner({ owner_id: bob.id }, ctx);
    expect(o.isSelf).toBe(false);
    expect(o.known).toBe(true);
    expect(o.name).toBe("鲍勃");
    expect(o.color).toBe("#524AE9");
  });

  it("目录查不到的人不得崩，也不能误判成自己", () => {
    const o = resolveOwner({ owner_id: "99999999-9999-4999-8999-999999999999" }, ctx);
    expect(o.isSelf).toBe(false);
    expect(o.known).toBe(false);
    expect(o.name).toBe("未知同事");
    expect(o.color).toBe(UNKNOWN_COLOR);
  });
});

describe("identity: 事件取色跟“人”走", () => {
  it("事件自带 color 时作为所有者显式覆盖", () => {
    expect(eventDisplayColor({ owner_id: alice.id, color: "#2E2A2B" }, ctx)).toBe("#2E2A2B");
  });

  it("他人 busy 事件被掩码（color=null）后，仍显示该人身份色", () => {
    // 关键回归：掩码清空了 color，但协同上必须“一眼看出是谁在忙”
    expect(eventDisplayColor({ owner_id: bob.id, color: null as any }, ctx)).toBe("#524AE9");
    expect(eventDisplayColor({ owner_id: bob.id, color: undefined }, ctx)).toBe("#524AE9");
  });

  it("ownerLabel: 自己显示“我”，他人显示姓名", () => {
    expect(ownerLabel({ owner_id: alice.id }, ctx)).toBe("我");
    expect(ownerLabel({ owner_id: bob.id }, ctx)).toBe("鲍勃");
  });
});
