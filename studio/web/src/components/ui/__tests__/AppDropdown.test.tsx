import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StudioShell } from "../../layout/StudioShell";
import { AppDropdown } from "../AppDropdown";

describe("AppDropdown", () => {
  afterEach(() => {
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

describe("StudioShell PWA navigation and status pills", () => {
  it("renders desktop and mobile PWA navigation with starting pill and logout action", () => {
    const onTabChange = vi.fn();
    const onLogout = vi.fn();
    render(
      <StudioShell activeTab="agent" onTabChange={onTabChange} backendStarting onLogout={onLogout}>
        <div>Body</div>
      </StudioShell>,
    );

    expect(screen.getByText("Đang khởi động")).toBeInTheDocument();

    const projectBtns = screen.getAllByRole("button", { name: "Dự án" });
    expect(projectBtns.length).toBeGreaterThanOrEqual(1);
    const firstBtn = projectBtns[0];
    if (firstBtn) fireEvent.click(firstBtn);
    expect(onTabChange).toHaveBeenCalledWith("projects");

    fireEvent.click(screen.getByRole("button", { name: "Đăng xuất" }));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });
});
