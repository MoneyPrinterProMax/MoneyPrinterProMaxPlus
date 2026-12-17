import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StudioShell } from "../../layout/StudioShell";
import { AppDropdown } from "../AppDropdown";
import { AppTextarea } from "../AppTextarea";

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

  it("exposes combobox name via aria-label when label is omitted", () => {
    const onChange = vi.fn();
    render(
      <AppDropdown
        aria-label="Chuẩn gợi ý AI"
        searchable={false}
        options={[
          { label: "YouTube Shorts", value: "youtube_shorts" },
          { label: "Facebook Reels", value: "facebook_only" },
        ]}
        value="youtube_shorts"
        onChange={onChange}
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Chuẩn gợi ý AI" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "Facebook Reels" }));
    expect(onChange).toHaveBeenCalledWith("facebook_only", {
      label: "Facebook Reels",
      value: "facebook_only",
    });
  });
});

describe("AppTextarea", () => {
  it("links label, fires onChange, and announces validation errors", () => {
    const onChange = vi.fn();
    render(
      <AppTextarea
        label="Mô tả video"
        value="Xin chào"
        error="Không được để trống"
        onChange={onChange}
      />,
    );

    const field = screen.getByLabelText("Mô tả video");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("Không được để trống");

    fireEvent.change(field, { target: { value: "Nội dung mới" } });
    expect(onChange).toHaveBeenCalledWith("Nội dung mới");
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

    const analyticsBtns = screen.getAllByRole("button", { name: "Phân tích" });
    expect(analyticsBtns.length).toBeGreaterThanOrEqual(1);
    const firstAnalyticsBtn = analyticsBtns[0];
    if (firstAnalyticsBtn) fireEvent.click(firstAnalyticsBtn);
    expect(onTabChange).toHaveBeenCalledWith("analytics");

    fireEvent.click(screen.getByRole("button", { name: "Đăng xuất" }));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });
});
