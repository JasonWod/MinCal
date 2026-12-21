import { describe, it, expect } from "vitest";
import { toCalendarEvent } from "../components/Calendar";
import {
  isOtherBusy,
  isOwnerOf,
  validateRange,
  toLocalInput,
  fromLocalInput,
  overlapsRange,
  nextHalfHour,
  truncate,
  calendarDropPatch,
} from "../lib/eventUtils";

describe("日历事件署名", () => {
  it("他人忙碌事件的标题保留创建者姓名", () => {
    const event = toCalendarEvent(
      {
        id: "event-1",
        owner_id: "user-1",
        owner_display_name: "张三",
        title: "内部评审",
        start_time: "2026-10-26T02:00:00.000Z",
        end_time: "2026-10-26T03:00:00.000Z",
        visibility: "busy",
        all_day: false,
        created_at: "2026-10-26T01:00:00.000Z",
        updated_at: "2026-10-26T01:00:00.000Z",
        version: 1,
      },
      "user-2"
    );

    expect(event.title).toBe("忙碌 · 张三");
  });
});

describe("isOtherBusy —— 只有别人的 busy 事件才显示为灰色忙碌", () => {
  it("自己的 busy 事件不应被判定为 busy（回归：托盘里自己的日程被显示成 Busy）", () => {
    expect(isOtherBusy({ visibility: "busy", owner_id: "local" }, "local")).toBe(false);
  });

  it("同事的 busy 事件应显示为忙碌", () => {
    expect(isOtherBusy({ visibility: "busy", owner_id: "u-100" }, "local")).toBe(true);
  });

  it("public 事件永远显示真实标题", () => {
    expect(isOtherBusy({ visibility: "public", owner_id: "u-100" }, "local")).toBe(false);
  });

  it("selfId 缺失（未初始化）时不做脱敏，避免误伤自己的日程", () => {
    expect(isOtherBusy({ visibility: "busy", owner_id: "u-100" }, "")).toBe(false);
  });
});

describe("isOwnerOf —— 单机模式下本地用户对自己日程有全部权限", () => {
  it("owner_id 与 selfId 相同 → 拥有", () => {
    expect(isOwnerOf({ owner_id: "local" }, "local")).toBe(true);
  });

  it("owner_id 不是自己 → 不拥有", () => {
    expect(isOwnerOf({ owner_id: "u-100" }, "local")).toBe(false);
  });

  it("owner_id 缺失/unknown 的脏数据视为自己的（可编辑，不至于卡死）", () => {
    expect(isOwnerOf({ owner_id: "" as string }, "local")).toBe(true);
    expect(isOwnerOf({ owner_id: "unknown" }, "local")).toBe(true);
  });
});

describe("validateRange —— 时间合法性", () => {
  it("正常区间通过", () => {
    expect(validateRange("2026-10-26T09:00", "2026-10-26T10:00")).toBeNull();
  });

  it("结束早于开始 → 报错", () => {
    expect(validateRange("2026-10-26T10:00", "2026-10-26T09:00")).toMatch(/晚于/);
  });

  it("结束等于开始 → 报错（0 长度事件不允许）", () => {
    expect(validateRange("2026-10-26T10:00", "2026-10-26T10:00")).toMatch(/晚于/);
  });

  it("空串 / 非法时间 → 报错", () => {
    expect(validateRange("", "2026-10-26T10:00")).toMatch(/开始/);
    expect(validateRange("2026-10-26T09:00", "not-a-date")).toMatch(/结束/);
  });
});

describe("datetime-local 双向转换", () => {
  it("ISO → 本地串 → ISO 往返一致", () => {
    const iso = new Date(2026, 9, 26, 14, 30).toISOString();
    const local = toLocalInput(iso);
    expect(local).toBe("2026-10-26T14:30");
    expect(fromLocalInput(local)).toBe(iso);
  });

  it("空值安全", () => {
    expect(toLocalInput(undefined)).toBe("");
    expect(toLocalInput(null)).toBe("");
    expect(fromLocalInput("")).toBe("");
  });
});

describe("overlapsRange —— 视图区间过滤", () => {
  const ev = { start_time: "2026-10-26T02:00:00.000Z", end_time: "2026-10-26T03:00:00.000Z" };

  it("区间内的事件命中", () => {
    expect(
      overlapsRange(ev, new Date("2026-10-26T00:00:00.000Z"), new Date("2026-10-27T00:00:00.000Z"))
    ).toBe(true);
  });

  it("区间外的事件不命中", () => {
    expect(
      overlapsRange(ev, new Date("2026-10-27T00:00:00.000Z"), new Date("2026-10-28T00:00:00.000Z"))
    ).toBe(false);
  });

  it("脏数据 end < start 不崩溃（按 start 计）", () => {
    const bad = { start_time: "2026-10-26T03:00:00.000Z", end_time: "2026-10-26T01:00:00.000Z" };
    expect(
      overlapsRange(bad, new Date("2026-10-26T00:00:00.000Z"), new Date("2026-10-27T00:00:00.000Z"))
    ).toBe(true);
  });
});

describe("nextHalfHour / truncate", () => {
  it("10:07 → 10:30", () => {
    const d = nextHalfHour(new Date(2026, 9, 26, 10, 7, 12));
    expect(d.getHours()).toBe(10);
    expect(d.getMinutes()).toBe(30);
    expect(d.getSeconds()).toBe(0);
  });

  it("10:45 → 11:00", () => {
    const d = nextHalfHour(new Date(2026, 9, 26, 10, 45));
    expect(d.getHours()).toBe(11);
    expect(d.getMinutes()).toBe(0);
  });

  it("超长标题被截断", () => {
    expect(truncate("A".repeat(80), 60).length).toBe(60);
  });
});
describe("calendarDropPatch（C02）", () => {
  const timed = {
    start_time: "2026-12-16T02:00:00.000Z", // 10:00 上海
    end_time: "2026-12-16T03:00:00.000Z",   // 11:00 上海
    all_day: false,
  };

  it("计时事件拖至次日全天区（end 为 null）时按自然日计算，不沿用旧结束点", () => {
    const patch = calendarDropPatch(
      { event: { start: new Date(2026, 11, 17), end: null, allDay: true } },
      timed
    );
    expect(patch).not.toBeNull();
    expect(patch!.all_day).toBe(true);
    expect(patch!.start_time).toBe(new Date(2026, 11, 17).toISOString());
    // 结束为次日零点（排他），绝不能回退到上一日期的旧结束点
    expect(patch!.end_time).toBe(new Date(2026, 11, 18).toISOString());
    expect(new Date(patch!.end_time).getTime()).toBeGreaterThan(new Date(patch!.start_time).getTime());
  });

  it("全天转计时显式关掉全天标记，缺省 30 分钟，优先采用给定结束时间", () => {
    const original = { start_time: "2026-12-16T00:00", end_time: "2026-12-17T00:00", all_day: true };
    const event = { start: new Date(2026, 11, 31, 23, 45), allDay: false, end: null };
    expect(calendarDropPatch({ event }, original)).toEqual({
      all_day: false, start_time: event.start.toISOString(), end_time: new Date(2027, 0, 1, 0, 15).toISOString(),
    });
    const end = new Date(2027, 0, 1, 1, 0);
    expect(calendarDropPatch({ event: { ...event, end } }, original)).toEqual({
      all_day: false, start_time: event.start.toISOString(), end_time: end.toISOString(),
    });
  });

  it("全天跨年移动保留自然日数量；缺失开始或零时长拒绝写入", () => {
    const original = { start_time: "2026-12-16T00:00", end_time: "2026-12-18T00:00", all_day: true };
    const start = new Date(2026, 11, 31);
    expect(calendarDropPatch({ event: { start, end: null } }, original)).toEqual({
      all_day: true, start_time: start.toISOString(), end_time: new Date(2027, 0, 2).toISOString(),
    });
    expect(calendarDropPatch({ event: { start: null, end: null } }, original)).toBeNull();
    expect(calendarDropPatch({ event: { start, end: start } }, original)).toBeNull();
  });

  it("同类移动缺结束时间时保留原持续时间", () => {
    const patch = calendarDropPatch(
      { event: { start: new Date("2026-12-16T04:00:00.000Z"), end: null, allDay: false } },
      timed
    );
    expect(patch!.start_time).toBe("2026-12-16T04:00:00.000Z");
    expect(patch!.end_time).toBe("2026-12-16T05:00:00.000Z"); // 保持 1 小时时长
    expect(patch!.all_day).toBe(false);
  });

  it("逆序区间返回 null，由调用方还原画面", () => {
    const patch = calendarDropPatch(
      { event: { start: new Date("2026-12-16T03:00:00.000Z"), end: new Date("2026-12-16T02:00:00.000Z"), allDay: false } },
      timed
    );
    expect(patch).toBeNull();
  });

  it("原事件时长非法时用 30 分钟兜底", () => {
    const patch = calendarDropPatch(
      { event: { start: new Date("2026-12-16T04:00:00.000Z"), end: null, allDay: false } },
      { start_time: "2026-12-16T03:00:00.000Z", end_time: "2026-12-16T02:00:00.000Z", all_day: false }
    );
    expect(patch!.end_time).toBe("2026-12-16T04:30:00.000Z");
  });
});

describe("nextHalfHour 边界（C10）", () => {
  it("10:30:18 返回严格晚于现在的 11:00，而不是已过去的 10:30", () => {
    const d = nextHalfHour(new Date(2026, 9, 26, 10, 30, 18));
    expect(d.getHours()).toBe(11);
    expect(d.getMinutes()).toBe(0);
  });

  it("恰好落在整点上时取下一个半点", () => {
    const d = nextHalfHour(new Date(2026, 9, 26, 10, 0, 0));
    expect(d.getHours()).toBe(10);
    expect(d.getMinutes()).toBe(30);
  });
});
