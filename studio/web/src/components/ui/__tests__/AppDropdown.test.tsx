import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: vi.fn((path: string) => path),
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: vi.fn(() => ({
    isMaximized: vi.fn().mockResolvedValue(false),
    onResized: vi.fn().mockResolvedValue(() => {}),
    minimize: vi.fn().mockResolvedValue(undefined),
    toggleMaximize: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  })),
}));

import { invoke } from "@tauri-apps/api/core";
import { StudioShell } from "../../layout/StudioShell";
import { AppDropdown } from "../AppDropdown";

function setTauriFlag(enabled: boolean) {
  const win = window as unknown as Record<string, unknown>;
  if (enabled) {
    win.__TAURI_INTERNALS__ = {};
  } else {
    delete win.__TAURI_INTERNALS__;
  }
}

describe("AppDropdown", () => {
  afterEach(() => {
    setTauriFlag(false);
    vi.clearAllMocks();
  });

  it("paginates large option lists and searches across all items", () => {
    const options = Array.from({ length: 200 }, (_, idx) => ({
      label: `Voice ${idx}`,
      value: `v${idx}`,
    }));
    const onChange = vi.fn();

    render(<AppDropdown label="Giọng đọc" options={options} value="v0" onChange={onChange} />);

    fireEvent.click(screen.getByRole("combobox", { name: "Giọng đọc" }));
    expect(screen.getAllByRole("option")).toHaveLength(80);

    fireEvent.click(screen.getByRole("button", { name: /Hiện thêm \(120\)/ }));
    expect(screen.getAllByRole("option")).toHaveLength(160);

    fireEvent.change(screen.getByPlaceholderText("Tìm kiếm..."), {
      target: { value: "Voice 195" },
    });
    const match = screen.getByRole("option", { name: "Voice 195" });
    fireEvent.click(match);
    expect(onChange).toHaveBeenCalledWith("v195", options[195]);
  });
});

describe("StudioShell desktop drag and startup badge", () => {
  afterEach(() => {
    setTauriFlag(false);
    vi.clearAllMocks();
  });

  it("invokes Win32 drag only on non-interactive header areas and renders starting pill", () => {
    setTauriFlag(true);
    const { container } = render(
      <StudioShell activeTab="studio" onTabChange={vi.fn()} backendStarting>
        <div>Body</div>
      </StudioShell>,
    );

    expect(screen.getByText("Đang khởi động")).toBeInTheDocument();

    const header = container.querySelector("header");
    expect(header).not.toBeNull();
    if (!header) return;

    const tabButton = screen.getByRole("button", { name: "Dự án" });
    fireEvent.mouseDown(tabButton, { button: 0, detail: 1 });
    expect(invoke).not.toHaveBeenCalledWith("start_window_drag");

    fireEvent.mouseDown(header, { button: 0, detail: 1 });
    expect(invoke).toHaveBeenCalledWith("start_window_drag");
  });
});
