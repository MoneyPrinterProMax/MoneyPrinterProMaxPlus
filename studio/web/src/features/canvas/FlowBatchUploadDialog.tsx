import { ArrowDown, ArrowUp, Film, GripVertical, ImageIcon, Plus, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppBadge } from "../../components/ui/AppBadge";
import { AppButton } from "../../components/ui/AppButton";
import { AppDialog } from "../../components/ui/AppDialog";
import type { TimelineAspect, TimelineFlowSlot } from "../../shared/api";
import {
  appendFilesToBatchPlan,
  assignExtraToBatchSlot,
  type BatchSlotPlan,
  type BatchSortMode,
  batchPlanToPairs,
  buildBatchSlotPlan,
  moveBatchSlotFile,
  swapBatchSlotFiles,
} from "./flowInstructions";

interface FlowBatchUploadDialogProps {
  open: boolean;
  files: File[];
  slots: TimelineFlowSlot[];
  aspect: TimelineAspect;
  onClose: () => void;
  onConfirm: (pairs: Array<{ slotIndex: number; file: File }>) => void;
}

type DragSource = { kind: "slot"; slotIndex: number } | { kind: "extra"; extraIndex: number };

const SORT_OPTIONS: ReadonlyArray<{ mode: BatchSortMode; label: string }> = [
  { mode: "oldest", label: "Cũ -> Mới" },
  { mode: "newest", label: "Mới -> Cũ" },
  { mode: "name", label: "Tên A-Z" },
];

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || /\.(jpe?g|png|webp|gif)$/i.test(file.name);
}

function formatFileTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "--:--:--";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function padSlot(slotIndex: number): string {
  return `S${String(slotIndex).padStart(2, "0")}`;
}

function thumbSizeClass(aspect: TimelineAspect): string {
  if (aspect === "16:9") return "h-10 w-16";
  if (aspect === "1:1") return "size-12";
  return "h-14 w-9";
}

function safeCreateObjectUrl(file: File): string {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return "";
  return URL.createObjectURL(file);
}

function safeRevokeObjectUrl(url: string) {
  if (!url || typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  URL.revokeObjectURL(url);
}

export function FlowBatchUploadDialog({
  open,
  files,
  slots,
  aspect,
  onClose,
  onConfirm,
}: FlowBatchUploadDialogProps) {
  const orderedSlots = useMemo(
    () => [...slots].sort((a, b) => a.slot_index - b.slot_index),
    [slots],
  );
  const orderedSlotIndices = useMemo(() => orderedSlots.map((s) => s.slot_index), [orderedSlots]);

  const [plan, setPlan] = useState<BatchSlotPlan>(() => ({ assignments: {}, extras: [] }));
  const [sortMode, setSortMode] = useState<BatchSortMode>("oldest");
  const [previewFile, setPreviewFile] = useState<File | null>(null);
  const [dragSource, setDragSource] = useState<DragSource | null>(null);
  const [hoverSlotIndex, setHoverSlotIndex] = useState<number | null>(null);

  const objectUrlsRef = useRef<Map<File, string>>(new Map());
  const fileKeysRef = useRef<WeakMap<File, number>>(new WeakMap());
  const nextFileKeyRef = useRef(0);
  const lastInitFilesRef = useRef<File[] | null>(null);
  const dragSourceRef = useRef<DragSource | null>(null);
  const hoverSlotRef = useRef<number | null>(null);
  const listContainerRef = useRef<HTMLDivElement | null>(null);

  const getFileKey = useCallback((file: File): number => {
    const existing = fileKeysRef.current.get(file);
    if (existing !== undefined) return existing;
    nextFileKeyRef.current += 1;
    fileKeysRef.current.set(file, nextFileKeyRef.current);
    return nextFileKeyRef.current;
  }, []);

  const ensureUrl = useCallback((file: File): string => {
    const existing = objectUrlsRef.current.get(file);
    if (existing !== undefined) return existing;
    const next = safeCreateObjectUrl(file);
    objectUrlsRef.current.set(file, next);
    return next;
  }, []);

  const revokeUrlForFile = useCallback((file: File) => {
    const url = objectUrlsRef.current.get(file);
    if (url !== undefined) {
      safeRevokeObjectUrl(url);
      objectUrlsRef.current.delete(file);
    }
  }, []);

  const revokeAllUrls = useCallback(() => {
    for (const url of objectUrlsRef.current.values()) {
      safeRevokeObjectUrl(url);
    }
    objectUrlsRef.current.clear();
  }, []);

  useEffect(() => {
    if (!open) {
      lastInitFilesRef.current = null;
      revokeAllUrls();
      setPreviewFile(null);
      setDragSource(null);
      dragSourceRef.current = null;
      setHoverSlotIndex(null);
      hoverSlotRef.current = null;
      return;
    }
    if (lastInitFilesRef.current === files) return;
    lastInitFilesRef.current = files;
    revokeAllUrls();
    const initialPlan = buildBatchSlotPlan(files, orderedSlots, "oldest", true);
    for (const file of files) {
      ensureUrl(file);
    }
    setSortMode("oldest");
    setPlan(initialPlan);
    setPreviewFile(null);
    setDragSource(null);
    dragSourceRef.current = null;
    setHoverSlotIndex(null);
    hoverSlotRef.current = null;
  }, [open, files, orderedSlots, ensureUrl, revokeAllUrls]);

  useEffect(() => {
    return () => {
      revokeAllUrls();
    };
  }, [revokeAllUrls]);

  const assignedCount = useMemo(
    () => orderedSlotIndices.filter((idx) => Boolean(plan.assignments[idx])).length,
    [orderedSlotIndices, plan.assignments],
  );

  function getAllStagedFiles(): File[] {
    const assigned = orderedSlotIndices
      .map((idx) => plan.assignments[idx])
      .filter((f): f is File => Boolean(f));
    return [...assigned, ...plan.extras];
  }

  function handleSortChange(mode: BatchSortMode) {
    setSortMode(mode);
    const allFiles = getAllStagedFiles();
    setPlan(buildBatchSlotPlan(allFiles, orderedSlots, mode, mode === "oldest"));
  }

  function handleAppendFiles(newFiles: File[]) {
    for (const file of newFiles) {
      ensureUrl(file);
    }
    setPlan((prev) => appendFilesToBatchPlan(prev, newFiles, orderedSlots));
  }

  function handleRemoveSlotFile(slotIndex: number) {
    const file = plan.assignments[slotIndex];
    if (!file) return;
    revokeUrlForFile(file);
    if (previewFile === file) setPreviewFile(null);
    setPlan((prev) => ({
      ...prev,
      assignments: { ...prev.assignments, [slotIndex]: null },
    }));
  }

  function handleRemoveExtraFile(extraIndex: number) {
    const file = plan.extras[extraIndex];
    if (!file) return;
    revokeUrlForFile(file);
    if (previewFile === file) setPreviewFile(null);
    setPlan((prev) => ({
      ...prev,
      extras: prev.extras.filter((_, i) => i !== extraIndex),
    }));
  }

  function handleTogglePreview(file: File) {
    setPreviewFile((cur) => (cur === file ? null : file));
  }

  function findSlotAtPoint(clientX: number, clientY: number): number | null {
    if (typeof document.elementFromPoint !== "function") return null;
    const hit = document.elementFromPoint(clientX, clientY);
    const row = hit?.closest<HTMLElement>("[data-batch-slot]");
    if (!row) return null;
    const raw = Number(row.dataset.batchSlot);
    return Number.isInteger(raw) ? raw : null;
  }

  function autoScrollNearEdge(clientY: number) {
    const container = listContainerRef.current?.closest<HTMLElement>(".overflow-y-auto");
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const edge = 56;
    if (clientY < rect.top + edge) {
      container.scrollTop -= 16;
    } else if (clientY > rect.bottom - edge) {
      container.scrollTop += 16;
    }
  }

  function beginDrag(source: DragSource, e: React.PointerEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    dragSourceRef.current = source;
    setDragSource(source);
    const initialHover = findSlotAtPoint(e.clientX, e.clientY);
    hoverSlotRef.current = initialHover;
    setHoverSlotIndex(initialHover);
  }

  function moveDrag(e: React.PointerEvent<HTMLButtonElement>) {
    if (!dragSourceRef.current) return;
    autoScrollNearEdge(e.clientY);
    const nextHover = findSlotAtPoint(e.clientX, e.clientY);
    if (nextHover !== hoverSlotRef.current) {
      hoverSlotRef.current = nextHover;
      setHoverSlotIndex(nextHover);
    }
  }

  function clearDrag() {
    dragSourceRef.current = null;
    hoverSlotRef.current = null;
    setDragSource(null);
    setHoverSlotIndex(null);
  }

  function endDrag(e: React.PointerEvent<HTMLButtonElement>) {
    const src = dragSourceRef.current;
    if (!src) return;
    const targetSlot = findSlotAtPoint(e.clientX, e.clientY) ?? hoverSlotRef.current;
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore if capture was already released.
    }
    if (targetSlot !== null) {
      setPlan((prev) => {
        if (src.kind === "slot") {
          return {
            ...prev,
            assignments: swapBatchSlotFiles(prev.assignments, src.slotIndex, targetSlot),
          };
        }
        return assignExtraToBatchSlot(prev, src.extraIndex, targetSlot);
      });
    }
    clearDrag();
  }

  function renderThumbnail(file: File | null, label: string, onClick?: () => void) {
    const frameCls = thumbSizeClass(aspect);
    if (!file) {
      return (
        <div
          className={[
            frameCls,
            "flex shrink-0 items-center justify-center rounded-ctrl-sm border border-dashed border-border bg-muted text-muted-foreground",
          ].join(" ")}
        >
          <Film className="size-3.5 opacity-60" />
        </div>
      );
    }
    const url = ensureUrl(file);
    const isImg = isImageFile(file);
    return (
      <button
        type="button"
        aria-label={`Xem nhanh ${label}`}
        onClick={onClick}
        className={[
          frameCls,
          "ui-transition relative shrink-0 overflow-hidden rounded-ctrl-sm border bg-black",
          previewFile === file
            ? "border-primary ring-2 ring-ring/30"
            : "border-border hover:border-border-strong",
        ].join(" ")}
      >
        {url ? (
          isImg ? (
            <img src={url} alt={file.name} className="h-full w-full object-cover" />
          ) : (
            <video
              src={`${url}#t=0.1`}
              muted
              playsInline
              preload="metadata"
              className="pointer-events-none h-full w-full object-cover"
            >
              <track kind="captions" />
            </video>
          )
        ) : (
          <span className="flex h-full w-full items-center justify-center text-muted-foreground">
            {isImg ? <ImageIcon className="size-4" /> : <Film className="size-4" />}
          </span>
        )}
      </button>
    );
  }

  const previewUrl = previewFile ? ensureUrl(previewFile) : "";
  const previewIsImg = previewFile ? isImageFile(previewFile) : false;
  const thumbFrame = thumbSizeClass(aspect);

  return (
    <AppDialog
      open={open}
      onClose={onClose}
      size="lg"
      fullscreen
      title="Sắp xếp clip nạp"
      subtitle={`${assignedCount}/${orderedSlots.length} cảnh · Kéo ≡ để đổi vị trí`}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="text-ctrl-sm font-medium text-muted-foreground tabular-nums">
            {plan.extras.length > 0
              ? `${plan.extras.length} tệp chưa gán`
              : `${assignedCount} clip sẵn sàng`}
          </span>
          <div className="flex items-center gap-2">
            <AppButton size="sm" variant="secondary" onClick={onClose}>
              Hủy
            </AppButton>
            <AppButton
              size="sm"
              variant="primary"
              disabled={assignedCount === 0}
              onClick={() => onConfirm(batchPlanToPairs(plan, orderedSlotIndices))}
            >
              Nạp {assignedCount} clip
            </AppButton>
          </div>
        </div>
      }
    >
      <div ref={listContainerRef} className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {SORT_OPTIONS.map((opt) => (
              <AppButton
                key={opt.mode}
                size="sm"
                variant={sortMode === opt.mode ? "primary" : "secondary"}
                aria-pressed={sortMode === opt.mode}
                onClick={() => handleSortChange(opt.mode)}
              >
                {opt.label}
              </AppButton>
            ))}
          </div>

          <label className="ui-transition inline-flex h-[var(--ctrl-sm-h)] shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-ctrl-sm border border-border bg-secondary px-2.5 text-ctrl-sm font-medium text-secondary-foreground hover:bg-secondary-hover has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
            <Plus className="size-3.5" />
            <span>Thêm tệp</span>
            <input
              type="file"
              multiple
              accept="video/*,image/*"
              aria-label="Thêm tệp vào đợt nạp"
              className="sr-only"
              onChange={(e) => {
                const picked = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = "";
                if (picked.length > 0) handleAppendFiles(picked);
              }}
            />
          </label>
        </div>

        {previewFile && previewUrl && (
          <div className="flex flex-col gap-2 rounded-card border border-border bg-stage p-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="m-0 truncate text-ctrl-sm font-medium text-foreground">
                  {previewFile.name}
                </p>
                <p className="m-0 text-meta text-muted-foreground tabular-nums">
                  {formatFileTime(previewFile.lastModified)}
                </p>
              </div>
              <button
                type="button"
                aria-label="Đóng xem nhanh"
                onClick={() => setPreviewFile(null)}
                className="ui-transition inline-flex size-[var(--ctrl-sm-h)] shrink-0 items-center justify-center rounded-ctrl-sm text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>
            <div className="flex items-center justify-center rounded-ctrl-sm bg-black p-1">
              {previewIsImg ? (
                <img
                  src={previewUrl}
                  alt={previewFile.name}
                  className="max-h-52 w-auto max-w-full object-contain"
                />
              ) : (
                <video
                  src={previewUrl}
                  controls
                  autoPlay
                  muted
                  playsInline
                  className="max-h-52 w-auto max-w-full object-contain"
                >
                  <track kind="captions" />
                </video>
              )}
            </div>
          </div>
        )}

        <div className="flex flex-col gap-2">
          {orderedSlots.map((slot, pos) => {
            const file = plan.assignments[slot.slot_index] ?? null;
            const pad = padSlot(slot.slot_index);
            const isDragSrc =
              dragSource?.kind === "slot" && dragSource.slotIndex === slot.slot_index;
            const isDropTarget = hoverSlotIndex === slot.slot_index && !isDragSrc;
            const willOverwrite = Boolean(slot.selected_file && file);

            return (
              <div
                key={slot.id}
                data-batch-slot={slot.slot_index}
                className={[
                  "ui-transition flex items-center gap-2 rounded-card border p-2",
                  isDropTarget
                    ? "border-primary bg-accent-soft ring-2 ring-ring/30"
                    : isDragSrc
                      ? "border-dashed border-primary bg-muted opacity-50"
                      : "border-border bg-card",
                ].join(" ")}
              >
                {file ? (
                  <button
                    type="button"
                    aria-label={`Kéo đổi vị trí ${pad}`}
                    title="Kéo để đổi vị trí"
                    onPointerDown={(e) =>
                      beginDrag({ kind: "slot", slotIndex: slot.slot_index }, e)
                    }
                    onPointerMove={moveDrag}
                    onPointerUp={endDrag}
                    onPointerCancel={clearDrag}
                    onLostPointerCapture={clearDrag}
                    className="inline-flex size-9 shrink-0 cursor-grab touch-none select-none items-center justify-center rounded-ctrl-sm text-muted-foreground hover:bg-secondary hover:text-foreground active:cursor-grabbing md:size-7"
                  >
                    <GripVertical className="size-4" />
                  </button>
                ) : (
                  <span
                    aria-hidden="true"
                    className="inline-flex size-9 shrink-0 items-center justify-center text-muted-foreground/30 md:size-7"
                  >
                    <GripVertical className="size-4" />
                  </span>
                )}

                {renderThumbnail(file, pad, file ? () => handleTogglePreview(file) : undefined)}

                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <AppBadge size="sm" variant={file ? "default" : "neutral"} label={pad} />
                    <span className="min-w-0 flex-1 truncate text-ctrl-sm font-semibold text-foreground">
                      {slot.title_vi || `Cảnh ${slot.slot_index}`}
                    </span>
                    {willOverwrite && <AppBadge size="sm" variant="warning" label="Ghi đè" />}
                  </div>
                  <div className="mt-0.5 flex min-w-0 items-center gap-2 text-meta text-muted-foreground">
                    <span className="min-w-0 flex-1 truncate">
                      {file ? file.name : "Chưa chọn clip"}
                    </span>
                    {file && (
                      <span className="shrink-0 tabular-nums">
                        {formatFileTime(file.lastModified)}
                      </span>
                    )}
                  </div>
                </div>

                {file && (
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      aria-label={`Đưa ${pad} lên`}
                      disabled={pos === 0}
                      onClick={() =>
                        setPlan((prev) => ({
                          ...prev,
                          assignments: moveBatchSlotFile(
                            prev.assignments,
                            orderedSlotIndices,
                            slot.slot_index,
                            -1,
                          ),
                        }))
                      }
                      className="ui-transition inline-flex size-8 items-center justify-center rounded-ctrl-sm text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-30 md:size-7"
                    >
                      <ArrowUp className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Đưa ${pad} xuống`}
                      disabled={pos === orderedSlots.length - 1}
                      onClick={() =>
                        setPlan((prev) => ({
                          ...prev,
                          assignments: moveBatchSlotFile(
                            prev.assignments,
                            orderedSlotIndices,
                            slot.slot_index,
                            1,
                          ),
                        }))
                      }
                      className="ui-transition inline-flex size-8 items-center justify-center rounded-ctrl-sm text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-30 md:size-7"
                    >
                      <ArrowDown className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Bỏ clip khỏi ${pad}`}
                      onClick={() => handleRemoveSlotFile(slot.slot_index)}
                      className="ui-transition inline-flex size-8 items-center justify-center rounded-ctrl-sm text-muted-foreground hover:bg-destructive-soft hover:text-destructive-fg md:size-7"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {plan.extras.length > 0 && (
          <section className="flex flex-col gap-2 border-t border-border pt-3">
            <span className="text-label font-semibold text-foreground">
              Tệp chưa gán ({plan.extras.length})
            </span>
            <div className="flex flex-col gap-1.5">
              {plan.extras.map((file, extraIndex) => {
                const isDragSrc =
                  dragSource?.kind === "extra" && dragSource.extraIndex === extraIndex;
                return (
                  <div
                    key={getFileKey(file)}
                    data-batch-extra={extraIndex}
                    className={[
                      "ui-transition flex items-center gap-2 rounded-card border p-2",
                      isDragSrc
                        ? "border-dashed border-primary bg-muted opacity-50"
                        : "border-border bg-muted",
                    ].join(" ")}
                  >
                    <button
                      type="button"
                      aria-label={`Kéo tệp chưa gán ${file.name}`}
                      title="Kéo vào cảnh để thay thế"
                      onPointerDown={(e) => beginDrag({ kind: "extra", extraIndex }, e)}
                      onPointerMove={moveDrag}
                      onPointerUp={endDrag}
                      onPointerCancel={clearDrag}
                      onLostPointerCapture={clearDrag}
                      className="inline-flex size-9 shrink-0 cursor-grab touch-none select-none items-center justify-center rounded-ctrl-sm text-muted-foreground hover:bg-secondary hover:text-foreground active:cursor-grabbing md:size-7"
                    >
                      <GripVertical className="size-4" />
                    </button>

                    <div className={[thumbFrame, "shrink-0"].join(" ")}>
                      {renderThumbnail(file, file.name, () => handleTogglePreview(file))}
                    </div>

                    <div className="min-w-0 flex-1">
                      <p className="m-0 truncate text-ctrl-sm font-medium text-foreground">
                        {file.name}
                      </p>
                      <p className="m-0 text-meta text-muted-foreground tabular-nums">
                        {formatFileTime(file.lastModified)}
                      </p>
                    </div>

                    <button
                      type="button"
                      aria-label={`Bỏ tệp chưa gán ${file.name}`}
                      onClick={() => handleRemoveExtraFile(extraIndex)}
                      className="ui-transition inline-flex size-8 shrink-0 items-center justify-center rounded-ctrl-sm text-muted-foreground hover:bg-destructive-soft hover:text-destructive-fg md:size-7"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </AppDialog>
  );
}
