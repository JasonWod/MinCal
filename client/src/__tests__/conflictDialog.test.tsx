import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { ConflictDialog } from "../components/ConflictDialog";
import { TrayPopup } from "../components/TrayPopup";
import { useEventStore } from "../stores/eventStore";
import { accountScope, changeOutbox, queued, readOutbox } from "../sync/outbox";
import * as api from "../lib/api";
import type { EventItem } from "../lib/types";

const server = "https://calendar.example.test";
const scope = accountScope(server, "u1");
const state = useEventStore.getState;
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const event: EventItem = {
  id: "e1", owner_id: "u1", title: "本地标题", location: "南京", description: "自带电脑",
  start_time: "2026-12-18T01:00:00.000Z", end_time: "2026-12-18T02:00:00.000Z",
  visibility: "busy", all_day: true, created_at: "2026-12-18T00:00:00.000Z",
  updated_at: "2026-12-18T00:00:00.000Z", version: 3,
};
async function seedConflicts(ids = ["e1"]) {
  api.setServer(server);
  state().setUser({ id: "u1", display_name: "U", username: "u", timezone: "UTC", color: "blue" });
  vi.spyOn(api.sync, "pull").mockResolvedValue({ events: [], version: 21 });
  vi.spyOn(api.sync, "push").mockImplementation(async ([c]) => ({
    results: [{ status: "updated", version: 22, id: String(c.data.id) }],
  }));
  await changeOutbox(scope, (draft) => {
    draft.version = 21;
    for (const id of ids) {
      const local = { ...event, id };
      draft.events.set(id, local);
      draft.pending.push(queued("update", { id, version: 2, title: local.title }));
      draft.conflicts.push({
        id, op: "update", server_version: 7, localSnapshot: local,
        serverSnapshot: { ...local, title: "远端标题", location: "上海", description: "", all_day: false, version: 7 },
        at: Date.now(),
      });
    }
  }, () => {});
  await state().refreshWorkspace();
}

describe("ConflictDialog：并排渲染", () => {
  it("并排展示本地与远端的标题、地点、说明和全天标记", async () => {
    await seedConflicts();
    render(<ConflictDialog onClose={() => {}} />);
    expect(screen.getByText("本地版本")).toBeTruthy();
    expect(screen.getByText("服务器版本 v7")).toBeTruthy();
    expect(screen.getByText("本地标题")).toBeTruthy();
    expect(screen.getByText("远端标题")).toBeTruthy();
    expect(screen.getByText(/南京/)).toBeTruthy();
    expect(screen.getByText(/上海/)).toBeTruthy();
    expect(screen.getByText(/自带电脑/)).toBeTruthy();
    expect(screen.getByText("全天")).toBeTruthy();
    expect(screen.getByTestId("conflict-columns").children).toHaveLength(2);
  });

  it("无冲突记录时不渲染任何内容", () => {
    const { container } = render(<ConflictDialog onClose={() => {}} />);
    expect(container.textContent).toBe("");
  });
});

describe("ConflictDialog：两个解决分支", () => {
  it("保留本地用事件版本重传，成功才清理", async () => {
    await seedConflicts();
    const onClose = vi.fn();
    render(<ConflictDialog onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: /保留本地/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(api.sync.push).toHaveBeenCalledWith([{ op: "update", data: expect.objectContaining({ version: 7, title: "本地标题" }) }]);
    expect((await readOutbox(scope)).conflicts).toHaveLength(0);
    expect(state().events[0].version).toBe(22);
  });

  it("采用远端写回服务器正文和版本并清空待传修改", async () => {
    await seedConflicts();
    const onClose = vi.fn();
    render(<ConflictDialog onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: /采用远端/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    const saved = await readOutbox(scope);
    expect(saved.events.get("e1")).toMatchObject({ version: 7, title: "远端标题", location: "上海", all_day: false });
    expect(saved.pending).toEqual([]);
    expect(saved.conflicts).toEqual([]);
  });

  it("网络失败仍保留冲突和用户选择，不显示成功", async () => {
    await seedConflicts();
    vi.mocked(api.sync.push).mockRejectedValue(new Error("网络失败"));
    const onClose = vi.fn();
    render(<ConflictDialog onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: /保留本地/ }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("网络失败"));
    expect(onClose).not.toHaveBeenCalled();
    expect((await readOutbox(scope)).conflicts).toHaveLength(1);
  });

  it("解决后仍有其他冲突时展示下一条并提示", async () => {
    await seedConflicts(["e1", "e2"]);
    render(<ConflictDialog onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /采用远端/ }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("仍有冲突"));
    expect(screen.getByText(/同步冲突（1）/)).toBeTruthy();
  });
});

describe("TrayPopup：冲突计数徽标", () => {
  it("标题区显示当前账号未处理冲突数", async () => {
    await seedConflicts(["e1", "e2"]);
    render(<TrayPopup />);
    const badge = screen.getByLabelText("未处理冲突 2");
    expect(badge.textContent).toContain("2");
  });

  it("没有冲突时不显示徽标", () => {
    render(<TrayPopup />);
    expect(screen.queryByLabelText(/未处理冲突/)).toBeNull();
  });
});

describe("TrayPopup：状态行", () => {
  it("同步摘要使用实际待上传数，错误提示保留完整原因", () => {
    const syncError = "写入失败".repeat(14);
    useEventStore.setState({ syncEnabled: true, syncStatus: "error", pendingCount: 2, syncError });
    render(<TrayPopup />);
    expect(screen.getByText("同步异常 · 2 项")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("2 项待上传");
    expect(screen.getByRole("button", { name: "立即同步" })).toBeTruthy();
  });

  it("离线时显示离线，不与仅本机同时出现", () => {
    useEventStore.setState({ syncEnabled: true, syncStatus: "offline" });
    render(<TrayPopup />);
    expect(screen.getByText("离线")).toBeTruthy();
    expect(screen.queryByText("仅本机")).toBeNull();
  });

  it("仅本机不显示无效的同步按钮，摘要直达同步设置", () => {
    render(<TrayPopup />);
    expect(screen.getByText("仅本机")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "立即同步" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "同步状态" }));
    expect(screen.getByRole("button", { name: "同步设置" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("「立即同步」按钮调用 syncNow（同一执行器入口）", () => {
    useEventStore.setState({ syncEnabled: true, syncStatus: "synced" });
    const spy = vi.spyOn(useEventStore.getState(), "syncNow").mockResolvedValue(undefined);
    render(<TrayPopup />);
    fireEvent.click(screen.getByRole("button", { name: "立即同步" }));
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
