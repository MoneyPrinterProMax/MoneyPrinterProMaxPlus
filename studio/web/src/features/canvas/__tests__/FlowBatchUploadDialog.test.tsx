import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineFlowSlot } from "../../../shared/api";
import { FlowBatchUploadDialog } from "../FlowBatchUploadDialog";

function makeSlot(index: number, title: string, selectedFile = ""): TimelineFlowSlot {
  return {
    id: `slot_${index}`,
    slot_index: index,
    title_vi: title,
    slug_filename: `S0${index}.mp4`,
    voiceover_vi: "",
    veo_prompt_en: "",
    flow_mode: "ingredients",
    camera_motion: "static",
    anchor_ingredient_id: "",
    ingredient_tags: [],
    tts_duration_sec: 0,
    recommended_flow_seconds: 4,
    extend_needed: false,
    status: selectedFile ? "matched" : "missing",
    status_note: "",
    matched_files: selectedFile ? [selectedFile] : [],
    selected_file: selectedFile,
    alternate_takes: [],
    matched_duration_sec: selectedFile ? 4 : 0,
    end_frame_url: "",
    prev_end_frame_url: "",
  };
}

describe("FlowBatchUploadDialog", () => {
  const createUrlSpy = vi.fn();
  const revokeUrlSpy = vi.fn();
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const origElementFromPoint = document.elementFromPoint;

  beforeEach(() => {
    let counter = 0;
    createUrlSpy.mockImplementation(() => `blob:test-${++counter}`);
    revokeUrlSpy.mockImplementation(() => {});
    Object.defineProperty(URL, "createObjectURL", { value: createUrlSpy, configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: revokeUrlSpy, configurable: true });
  });

  afterEach(() => {
    createUrlSpy.mockReset();
    revokeUrlSpy.mockReset();
    Object.defineProperty(URL, "createObjectURL", { value: origCreate, configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: origRevoke, configurable: true });
    Object.defineProperty(document, "elementFromPoint", {
      value: origElementFromPoint,
      configurable: true,
    });
    vi.restoreAllMocks();
  });

  it("auto-maps explicit prefix + oldest-to-newest, sorts, reorders by buttons, removes, confirms, and revokes URLs", () => {
    const f1 = new File(["1"], "clip_b.mp4", { type: "video/mp4", lastModified: 1000 });
    const f2 = new File(["2"], "clip_a.mp4", { type: "video/mp4", lastModified: 2000 });
    const f3 = new File(["3"], "S03_hero.mp4", { type: "video/mp4", lastModified: 500 });
    const slots = [makeSlot(1, "Mở đầu"), makeSlot(2, "Giữa"), makeSlot(3, "Kết", "old_s03.mp4")];
    const onConfirm = vi.fn();
    const onClose = vi.fn();

    const { rerender, unmount } = render(
      <FlowBatchUploadDialog
        open
        files={[f2, f3, f1]}
        slots={slots}
        aspect="9:16"
        onClose={onClose}
        onConfirm={onConfirm}
      />,
    );

    const row1 = document.querySelector('[data-batch-slot="1"]') as HTMLElement;
    const row2 = document.querySelector('[data-batch-slot="2"]') as HTMLElement;
    const row3 = document.querySelector('[data-batch-slot="3"]') as HTMLElement;
    expect(row1.textContent).toContain("clip_b.mp4");
    expect(row2.textContent).toContain("clip_a.mp4");
    expect(row3.textContent).toContain("S03_hero.mp4");
    expect(row3.textContent).toContain("Ghi đè");

    // Quick sort: Mới -> Cũ
    fireEvent.click(screen.getByRole("button", { name: "Mới -> Cũ" }));
    expect(row1.textContent).toContain("clip_a.mp4");
    expect(row2.textContent).toContain("clip_b.mp4");
    expect(row3.textContent).toContain("S03_hero.mp4");

    // Quick sort: Tên A-Z
    fireEvent.click(screen.getByRole("button", { name: "Tên A-Z" }));
    expect(row1.textContent).toContain("clip_a.mp4");
    expect(row2.textContent).toContain("clip_b.mp4");
    expect(row3.textContent).toContain("S03_hero.mp4");

    // Move S01 down -> swaps S01 and S02
    fireEvent.click(screen.getByRole("button", { name: "Đưa S01 xuống" }));
    expect(row1.textContent).toContain("clip_b.mp4");
    expect(row2.textContent).toContain("clip_a.mp4");

    // Move S02 up -> swaps back
    fireEvent.click(screen.getByRole("button", { name: "Đưa S02 lên" }));
    expect(row1.textContent).toContain("clip_a.mp4");
    expect(row2.textContent).toContain("clip_b.mp4");

    // Remove S02 file -> confirms remaining 2 pairs
    fireEvent.click(screen.getByRole("button", { name: "Bỏ clip khỏi S02" }));
    expect(row2.textContent).toContain("Chưa chọn clip");

    fireEvent.click(screen.getByRole("button", { name: "Nạp 2 clip" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm.mock.calls[0]?.[0]).toEqual([
      { slotIndex: 1, file: f2 },
      { slotIndex: 3, file: f3 },
    ]);

    // Closing revokes remaining object URLs
    rerender(
      <FlowBatchUploadDialog
        open={false}
        files={[]}
        slots={slots}
        aspect="9:16"
        onClose={onClose}
        onConfirm={onConfirm}
      />,
    );
    expect(revokeUrlSpy).toHaveBeenCalledWith("blob:test-1");
    expect(revokeUrlSpy).toHaveBeenCalledWith("blob:test-2");
    expect(revokeUrlSpy).toHaveBeenCalledWith("blob:test-3");
    unmount();
  });

  it("supports pointer drag-and-drop between slots and from overflow extras", () => {
    const f1 = new File(["1"], "first.mp4", { type: "video/mp4", lastModified: 1000 });
    const f2 = new File(["2"], "second.mp4", { type: "video/mp4", lastModified: 2000 });
    const fExtra = new File(["3"], "extra.mp4", { type: "video/mp4", lastModified: 3000 });
    const slots = [makeSlot(1, "Cảnh 1"), makeSlot(2, "Cảnh 2")];

    render(
      <FlowBatchUploadDialog
        open
        files={[f1, f2, fExtra]}
        slots={slots}
        aspect="16:9"
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    const row1 = document.querySelector('[data-batch-slot="1"]') as HTMLElement;
    const row2 = document.querySelector('[data-batch-slot="2"]') as HTMLElement;
    expect(row1.textContent).toContain("first.mp4");
    expect(row2.textContent).toContain("second.mp4");
    expect(screen.getByText("Tệp chưa gán (1)")).toBeInTheDocument();

    Object.defineProperty(document, "elementFromPoint", {
      value: () => row2,
      configurable: true,
    });

    // Drag S01 onto S02
    const handle1 = screen.getByRole("button", { name: "Kéo đổi vị trí S01" });
    fireEvent.pointerDown(handle1, { pointerId: 1, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(handle1, { pointerId: 1, clientX: 20, clientY: 120 });
    fireEvent.pointerUp(handle1, { pointerId: 1, clientX: 20, clientY: 120 });

    expect(row1.textContent).toContain("second.mp4");
    expect(row2.textContent).toContain("first.mp4");

    // Drag overflow extra onto S02
    Object.defineProperty(document, "elementFromPoint", {
      value: () => row2,
      configurable: true,
    });
    const extraHandle = screen.getByRole("button", { name: "Kéo tệp chưa gán extra.mp4" });
    fireEvent.pointerDown(extraHandle, { pointerId: 2, clientX: 20, clientY: 240 });
    fireEvent.pointerMove(extraHandle, { pointerId: 2, clientX: 20, clientY: 120 });
    fireEvent.pointerUp(extraHandle, { pointerId: 2, clientX: 20, clientY: 120 });

    expect(row2.textContent).toContain("extra.mp4");
    expect(screen.getByRole("button", { name: "Kéo tệp chưa gán first.mp4" })).toBeInTheDocument();
  });
});
