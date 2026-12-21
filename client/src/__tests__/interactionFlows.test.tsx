import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FullCalendar } from "../components/Calendar";
import { TrayPopup } from "../components/TrayPopup";
import { Settings } from "../components/Settings";
import { useEventStore, disconnectWS } from "../stores/eventStore";
import * as api from "../lib/api";
import * as local from "../lib/localStore";
import { accountScope, readOutbox } from "../sync/outbox";

const calendar = vi.hoisted(() => ({ props: {} as any, today: vi.fn() }));
vi.mock("@fullcalendar/react", async () => {
  const React = await import("react");
  return { default: React.forwardRef((props: any, ref: any) => {
    calendar.props = props;
    React.useImperativeHandle(ref, () => ({ getApi: () => ({ today: calendar.today }) }));
    return <button onClick={() => props.dateClick({ date: new Date(2027, 1, 12, 10), allDay: false })}>选择2月12日10点</button>;
  }) };
});

it("注册使用用户名和所选颜色，登录后迁入本机日程，资料保存失败保留原资料和输入", async () => {
  const profile = { ...user, display_name: user.username, color: "#10B981" };
  const state = useEventStore.getState();
  await state.localCreate(draft);
  const register = vi.spyOn(api.auth, "register").mockResolvedValue(profile);
  vi.spyOn(api.auth, "login").mockResolvedValue({ access_token: "mock", refresh_token: "mock" });
  vi.spyOn(api, "setToken").mockResolvedValue(undefined);
  vi.spyOn(api.auth, "me").mockResolvedValue(profile);
  vi.spyOn(api.sync, "push").mockRejectedValue(new Error("offline"));
  const patch = vi.spyOn(api.auth, "updateProfile").mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ ...profile, color: "#EC4899", display_name: "小陈" });
  render(<Settings initialSection="sync" onClose={vi.fn()} />);
  const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  fill("服务器地址", "https://team.example.test");
  fill("用户名", user.username);
  fill("密码", "sample");
  click("账号颜色 #10B981");
  click("注册并连接");
  await screen.findByText("已将 1 项本机日程迁入当前账号。");
  expect(register).toHaveBeenCalledWith({ username: user.username, password: "sample", display_name: user.username, color: profile.color });
  expect(await local.getAllLocalEvents()).toHaveLength(0);
  expect(await pending()).toHaveLength(1);
  click("个人信息");
  fill("显示名称", "小陈");
  click("个人颜色 #EC4899");
  click("保存信息");
  await screen.findByText(/个人信息未保存/);
  expect(useEventStore.getState().currentUser).toEqual(profile);
  expect((screen.getByLabelText("显示名称") as HTMLInputElement).value).toBe("小陈");
  click("保存信息");
  await screen.findByText("个人信息已保存");
  expect(patch).toHaveBeenCalledWith({ display_name: "小陈", color: "#EC4899" });
  expect(useEventStore.getState().events[0]).toMatchObject({ owner_display_name: "小陈", owner_color: "#EC4899" });
});
afterEach(() => { cleanup(); disconnectWS(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });
const user = { id: "u1", username: "tester", display_name: "测试用户", timezone: "UTC", color: "blue" };
const draft = { title: "测试日程", start_time: "2027-02-12T10:00:00Z", end_time: "2027-02-12T11:00:00Z" };
const pending = async () => (await readOutbox(accountScope(api.getServer(), user.id))).pending;
const reply = (status: string, version?: number) => async ([change]: Parameters<typeof api.sync.push>[0]) =>
  ({ results: [{ id: String(change.data.id), status, version, server_version: version }] });

it("点击日历日期使用该格子的时间；自己的日程可拖动，他人日程只读", async () => {
  const input = userEvent.setup();
  await useEventStore.getState().localCreate(draft);
  render(<FullCalendar />);
  expect(calendar.props.events).toHaveLength(1);
  expect(calendar.props.events[0].editable).toBe(true);
  expect(calendar.props.slotMinTime).toBe("00:00:00");
  await input.click(screen.getByText("选择2月12日10点"));
  expect((screen.getByLabelText("开始时间") as HTMLInputElement).value).toBe("2027-02-12T10:00");
});

it("拖动自己的日程到新时间：本地生效并进入同步队列", async () => {
  api.setServer("https://calendar.example.test");
  useEventStore.getState().setUser(user);
  vi.spyOn(api.sync, "push").mockImplementation(reply("forbidden"));
  vi.spyOn(api.sync, "pull").mockResolvedValue({ events: [], version: 1 });
  vi.stubGlobal("WebSocket", class { readyState = 1; close() {} });
  await useEventStore.getState().localCreate(draft);
  const ev = useEventStore.getState().events[0];
  render(<FullCalendar />);
  calendar.props.eventDrop({
    event: { id: ev.id, start: new Date("2027-03-01T09:00:00Z"), end: new Date("2027-03-01T10:00:00Z") },
    revert: vi.fn(),
  });
  await vi.waitFor(() => {
    const updated = useEventStore.getState().events.find((e) => e.id === ev.id);
    expect(updated!.start_time).toBe("2027-03-01T09:00:00.000Z");
    expect(updated!.end_time).toBe("2027-03-01T10:00:00.000Z");
  });
  // 拖拽前 localCreate 已入队一条 create，拖拽再入队一条 update。
  expect(useEventStore.getState().pendingCount).toBe(2);
});

it("他人日程不可拖动；拖拽失败时回滚", async () => {
  await useEventStore.getState().localCreate(draft);
  const ev = useEventStore.getState().events[0];
  useEventStore.setState({ selfId: "other" });
  render(<FullCalendar />);
  expect(calendar.props.events[0].editable).toBe(false);
  const revert = vi.fn();
  calendar.props.eventDrop({ event: { id: ev.id, start: new Date("2027-03-01T09:00:00Z"), end: new Date("2027-03-01T10:00:00Z") }, revert });
  await vi.waitFor(() => expect(revert).toHaveBeenCalled());
  expect(useEventStore.getState().events.find((e) => e.id === ev.id)!.start_time).toBe(draft.start_time);
});

it("托盘显示跨夜日程，结束恰好在今日零点的日程不占用今日", async () => {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const start = new Date(today); start.setHours(-1);
  const end = new Date(today); end.setHours(1);
  await useEventStore.getState().localCreate({ title: "跨夜会议", start_time: start.toISOString(), end_time: end.toISOString() });
  await useEventStore.getState().localCreate({ title: "昨天已结束", start_time: start.toISOString(), end_time: today.toISOString() });
  render(<TrayPopup />);
  expect(screen.getByText("跨夜会议")).toBeTruthy();
  expect(screen.queryByText("昨天已结束")).toBeNull();
});

it("他人日程右键只有查看入口，没有删除", async () => {
  await useEventStore.getState().localCreate(draft);
  useEventStore.setState({ selfId: "other" });
  // The chosen event date is independent of today.
  render(<FullCalendar />);
  const el = document.createElement("div"); document.body.append(el);
  calendar.props.eventDidMount({ el, event: { id: useEventStore.getState().events[0].id } });
  fireEvent.contextMenu(el);
  expect(screen.getByRole("menuitem", { name: "查看日程" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: /删除/ })).toBeNull();
  el.remove();
});

it("本地落盘失败不把日程加入内存或发起同步", async () => {
  const push = vi.spyOn(api.sync, "push");
  vi.spyOn(local, "commitWorkspace").mockRejectedValueOnce(new Error("quota"));
  await expect(useEventStore.getState().localCreate(draft)).rejects.toThrow("quota");
  expect(useEventStore.getState().events).toHaveLength(0);
  expect(push).not.toHaveBeenCalled();
});

describe("同步失败与重试", () => {
  it("forbidden 不显示已同步，队列持久保留；重试成功才移除", async () => {
    api.setServer("https://calendar.example.test");
    useEventStore.getState().setUser(user);
    vi.spyOn(api.sync, "push").mockImplementationOnce(reply("forbidden"))
      .mockImplementationOnce(reply("created", 5));
    vi.spyOn(api.sync, "pull").mockResolvedValue({ events: [], version: 5 });
    vi.stubGlobal("WebSocket", class { readyState = 1; close() {} });
    await useEventStore.getState().localCreate(draft);
    await useEventStore.getState().syncNow();
    expect(useEventStore.getState().syncStatus).toBe("error");
    expect(useEventStore.getState().pendingCount).toBe(1);
    expect(await pending()).toHaveLength(1);
    await useEventStore.getState().syncNow();
    expect(useEventStore.getState().pendingCount).toBe(0);
    expect(await pending()).toHaveLength(0);
    expect(useEventStore.getState().syncStatus).toBe("synced");
  });

  it("conflict 进入冲突态，队列保留；保留我的后按服务器最新版本重推", async () => {
    api.setServer("https://calendar.example.test");
    useEventStore.getState().setUser(user);
    const push = vi.spyOn(api.sync, "push")
      .mockImplementationOnce(reply("created", 5))
      .mockImplementationOnce(reply("conflict", 7))
      .mockImplementation(reply("updated", 22));
    vi.spyOn(api.sync, "pull").mockResolvedValue({ events: [], version: 21 });
    vi.stubGlobal("WebSocket", class { readyState = 1; close() {} });
    await useEventStore.getState().localCreate(draft);
    await useEventStore.getState().syncNow();
    await useEventStore.getState().localUpdate(useEventStore.getState().events[0].id, { title: "改个标题" });
    await useEventStore.getState().syncNow();
    expect(useEventStore.getState().syncStatus).toBe("conflict");
    expect(useEventStore.getState().conflicts).toMatchObject([{ id: useEventStore.getState().events[0].id, server_version: 7 }]);
    expect(useEventStore.getState().pendingCount).toBe(1);
    expect(await pending()).toHaveLength(1);
    await useEventStore.getState().resolveConflict("mine");
    expect(useEventStore.getState().pendingCount).toBe(0);
    expect(useEventStore.getState().conflicts).toHaveLength(0);
    expect(useEventStore.getState().syncStatus).toBe("synced");
    // 重推时携带的是服务器最新版本号
    const lastPush = push.mock.calls[push.mock.calls.length - 1][0];
    expect(lastPush[0].data.version).toBe(7);
  });

  it("采用服务器版本：丢弃本地队列条目并拉取服务器数据", async () => {
    api.setServer("https://calendar.example.test");
    useEventStore.getState().setUser(user);
    vi.spyOn(api.sync, "push").mockImplementation(reply("conflict", 7));
    vi.spyOn(api.sync, "pull").mockImplementation(async (since) => ({
      events: since < 7 ? [{ ...useEventStore.getState().events[0], title: "服务器日程", version: 7 }] : [],
      version: 21,
    }));
    vi.stubGlobal("WebSocket", class { readyState = 1; close() {} });
    await useEventStore.getState().localCreate(draft);
    await useEventStore.getState().syncNow();
    expect(useEventStore.getState().syncStatus).toBe("conflict");
    await useEventStore.getState().resolveConflict("server");
    expect(useEventStore.getState().pendingCount).toBe(0);
    expect(useEventStore.getState().conflicts).toHaveLength(0);
    expect(useEventStore.getState().syncStatus).toBe("synced");
    expect(await pending()).toHaveLength(0);
    expect(useEventStore.getState().events[0]).toMatchObject({ title: "服务器日程", version: 7 });
  });

  it("HTTP 401 保留待上传记录，不显示已同步", async () => {
    api.setServer("https://calendar.example.test");
    api.setToken("expired-test-token");
    useEventStore.getState().setUser(user);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    await useEventStore.getState().localCreate(draft);
    await useEventStore.getState().syncNow();
    expect(useEventStore.getState().syncStatus).toBe("error");
    expect(useEventStore.getState().pendingCount).toBe(1);
  });
});

it("设置显示真实同步状态、保存反馈，并约束键盘焦点", async () => {
  const input = userEvent.setup();
  useEventStore.getState().setUser(user);
  useEventStore.setState({ syncStatus: "offline" });
  const onClose = vi.fn();
  render(<Settings onClose={onClose} />);
  expect(screen.getByText(/跟随设备/)).toBeTruthy();
  await input.click(screen.getByRole("button", { name: "保存信息" }));
  expect(screen.getByRole("status").textContent).toContain("已保存");
  await input.click(screen.getByRole("button", { name: "同步设置" }));
  expect(screen.getByText(/同步异常/)).toBeTruthy();
  const close = screen.getByRole("button", { name: "关闭设置" });
  close.focus();
  await input.tab({ shift: true });
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /断开同步/ }));
});
