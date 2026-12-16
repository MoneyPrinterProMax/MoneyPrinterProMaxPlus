import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatDateTime } from "../../../shared/dateTime";
import * as tauri from "../../../shared/tauri";
import { TasksPage } from "../TasksPage";

const apiMocks = vi.hoisted(() => ({
  fetchTasks: vi.fn(),
  fetchTaskLinks: vi.fn(),
  deleteTask: vi.fn(),
}));

vi.mock("../../../shared/api", async () => {
  const actual = await vi.importActual<typeof import("../../../shared/api")>("../../../shared/api");
  return {
    ...actual,
    ...apiMocks,
  };
});

describe("TasksPage publication timestamps", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("replaces raw task IDs with formatted timestamps in table and delete dialog", async () => {
    const publishedEpoch = 1797415200; // 2026-12-16T10:00:00Z
    const updatedEpoch = 1797411600; // 2026-12-16T09:00:00Z

    apiMocks.fetchTasks.mockResolvedValue({
      tasks: [
        {
          task_id: "2ad98fcb-2f40-4444-8888-111111111111",
          state: 1,
          progress: 100,
          cross_post_published_at: publishedEpoch,
          updated_at: updatedEpoch,
          videos: ["/tasks/2ad98fcb-2f40-4444-8888-111111111111/final-1.mp4"],
          params: { video_subject: "Tập 1 - Hiên Gỗ" },
        },
        {
          task_id: "7f7e65e7-e650-4444-8888-222222222222",
          state: 1,
          progress: 100,
          updated_at: updatedEpoch,
          videos: ["/tasks/2ad98fcb-2f40-4444-8888-111111111111/final-1.mp4"],
          params: { video_subject: "Tập 1 - Hiên Gỗ" },
        },
      ],
      total: 2,
      page: 1,
      page_size: 50,
    });
    apiMocks.fetchTaskLinks.mockResolvedValue({ links: {} });

    const zipSpy = vi.spyOn(tauri, "downloadTaskExportZip").mockResolvedValue(undefined);
    const getBackendSpy = vi.spyOn(tauri, "getBackendInfo").mockResolvedValue({
      serverId: "local",
      baseUrl: "http://127.0.0.1:23262",
      token: "",
      mode: "local",
      isRemote: false,
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <TasksPage serverId="local" projects={[]} activeProject={null} />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByText("Tập 1 - Hiên Gỗ")).toHaveLength(2);
    });

    const downloadBtns = screen.getAllByRole("button", { name: "Tải xuống" });
    if (!downloadBtns[0]) throw new Error("Expected download button");
    fireEvent.click(downloadBtns[0]);
    await waitFor(() => {
      expect(getBackendSpy).toHaveBeenCalled();
      expect(zipSpy).toHaveBeenCalledWith(
        "2ad98fcb-2f40-4444-8888-111111111111",
        "Tập 1 - Hiên Gỗ",
        expect.objectContaining({ baseUrl: "http://127.0.0.1:23262" }),
      );
    });

    expect(screen.getByRole("columnheader", { name: "Thời gian xuất bản" })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Mã" })).not.toBeInTheDocument();
    expect(screen.getByText(formatDateTime(publishedEpoch))).toBeInTheDocument();
    expect(screen.getByText(formatDateTime(updatedEpoch))).toBeInTheDocument();
    expect(screen.queryByText(/2ad98fcb-2f4/)).not.toBeInTheDocument();
    expect(screen.queryByText(/7f7e65e7-e65/)).not.toBeInTheDocument();

    const deleteButtons = screen.getAllByRole("button", { name: "Xóa" });
    const firstDeleteBtn = deleteButtons[0];
    if (!firstDeleteBtn) throw new Error("Expected delete button");
    fireEvent.click(firstDeleteBtn);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Xóa tác vụ" })).toBeInTheDocument();
    expect(within(dialog).queryByText(/2ad98fcb-2f4/)).not.toBeInTheDocument();
    expect(
      within(dialog).getByText(new RegExp(formatDateTime(publishedEpoch).replace(/\//g, "\\/"))),
    ).toBeInTheDocument();
  });
});
