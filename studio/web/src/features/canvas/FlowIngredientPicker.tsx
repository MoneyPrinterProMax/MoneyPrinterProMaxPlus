import { Check, Download, FolderPlus, Plus, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { StudioIngredient } from "../../shared/api";
import { type BackendInfo, downloadMediaFile, resolveMediaSrc } from "../../shared/tauri";
import { toast } from "../../shared/toastStore";
import { ingredientDownloadFilename, ingredientDownloadUrl } from "./flowInstructions";

interface FlowIngredientPickerProps {
  ingredients: StudioIngredient[];
  selectedIds: string[];
  projectId?: string;
  backendInfo: BackendInfo | null;
  onChange: (nextIds: string[]) => void;
  onCreateIngredient?: () => void;
  onOpenIngredients?: () => void;
  compact?: boolean;
}

export function FlowIngredientPicker({
  ingredients,
  selectedIds,
  projectId = "",
  backendInfo,
  onChange,
  onCreateIngredient,
  onOpenIngredients,
  compact = false,
}: FlowIngredientPickerProps) {
  const [open, setOpen] = useState(false);
  const [copiedTag, setCopiedTag] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedItems = useMemo(
    () => ingredients.filter((ing) => selectedSet.has(ing.id)),
    [ingredients, selectedSet],
  );
  const orderedIngredients = useMemo(() => {
    const inProject = ingredients.filter((ing) => projectId && ing.project_id === projectId);
    const others = ingredients.filter((ing) => !projectId || ing.project_id !== projectId);
    return [...inProject, ...others];
  }, [ingredients, projectId]);

  useEffect(() => {
    if (!open) return;
    const firstBtn = dialogRef.current?.querySelector<HTMLButtonElement>("button");
    firstBtn?.focus();

    function onDocPointerDown(e: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    function onDocKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onDocPointerDown);
    document.addEventListener("keydown", onDocKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onDocPointerDown);
      document.removeEventListener("keydown", onDocKeyDown);
    };
  }, [open]);

  function handlePopoverKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const buttons = Array.from(
      dialogRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? [],
    );
    if (buttons.length === 0) return;
    e.preventDefault();
    const activeIdx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const delta = e.key === "ArrowDown" ? 1 : -1;
    const nextIdx = activeIdx < 0 ? 0 : (activeIdx + delta + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
  }

  function toggleIngredient(id: string) {
    if (selectedSet.has(id)) {
      onChange(selectedIds.filter((x) => x !== id));
    } else {
      onChange([...selectedIds, id]);
    }
  }

  function thumbFor(ing: StudioIngredient): string {
    if (!backendInfo) return "";
    const primary = ing.reference_assets.find((a) => a.is_primary) ?? ing.reference_assets[0];
    if (!primary) return "";
    return resolveMediaSrc(primary.thumb_url || primary.media_url, backendInfo);
  }

  function downloadUrlFor(ing: StudioIngredient): string {
    const primary = ing.reference_assets.find((a) => a.is_primary) ?? ing.reference_assets[0];
    return ingredientDownloadUrl(primary?.media_url ?? "", backendInfo);
  }

  async function handleDownloadIngredient(url: string, filename: string) {
    try {
      await downloadMediaFile(url, filename);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Không thể tải ảnh nguyên liệu");
    }
  }

  async function handleCopyTag(tagName: string) {
    try {
      await navigator.clipboard.writeText(tagName);
      setCopiedTag(tagName);
      window.setTimeout(() => setCopiedTag((cur) => (cur === tagName ? null : cur)), 1200);
      toast.success(`Đã chép tên nguyên liệu: ${tagName}`);
    } catch {
      toast.error("Không thể sao chép vào clipboard");
    }
  }

  const directCreate = orderedIngredients.length === 0 && Boolean(onCreateIngredient);

  return (
    <div ref={rootRef} className="relative flex flex-wrap items-center gap-1">
      {selectedItems.map((ing) => {
        const thumb = thumbFor(ing);
        const downloadHref = downloadUrlFor(ing);
        return (
          <span
            key={ing.id}
            className={[
              "inline-flex items-center gap-1 rounded-full border border-border bg-card text-foreground",
              compact
                ? "px-2 py-0.5 text-[11px] md:px-1.5 md:text-[10px]"
                : "px-2.5 py-0.5 text-xs font-medium md:px-2 md:text-[11px]",
            ].join(" ")}
          >
            {thumb && (
              <img
                src={thumb}
                alt={ing.name}
                width={16}
                height={16}
                loading="lazy"
                decoding="async"
                className="size-4 shrink-0 rounded-full object-cover"
              />
            )}
            <button
              type="button"
              aria-label={`Chép tên ${ing.tag}`}
              title={`Chép tên trùng Flow: ${ing.tag}`}
              onClick={() => void handleCopyTag(ing.tag)}
              className="ui-transition inline-flex min-h-7 items-center gap-0.5 rounded px-1 font-medium hover:text-primary md:min-h-6"
            >
              <span>@{ing.tag}</span>
              {copiedTag === ing.tag && <Check className="size-3 text-primary" />}
            </button>
            {downloadHref && (
              <button
                type="button"
                aria-label={`Tải ảnh ${ing.tag}`}
                title={`Tải ${ingredientDownloadFilename(ing)}`}
                onClick={() =>
                  void handleDownloadIngredient(downloadHref, ingredientDownloadFilename(ing))
                }
                className="ui-transition inline-flex size-7 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground md:size-6"
              >
                <Download className="size-3" />
              </button>
            )}
            <button
              type="button"
              aria-label={`Bỏ @${ing.tag}`}
              onClick={() => toggleIngredient(ing.id)}
              className="ui-transition inline-flex size-7 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground md:size-6"
            >
              <X className="size-3" />
            </button>
          </span>
        );
      })}

      <button
        type="button"
        aria-expanded={directCreate ? undefined : open}
        aria-haspopup="dialog"
        onClick={() => {
          if (directCreate && onCreateIngredient) {
            onCreateIngredient();
            return;
          }
          setOpen((v) => !v);
        }}
        className={[
          "ui-transition inline-flex items-center gap-1 rounded-full border border-dashed border-border-strong bg-muted/60 font-medium text-foreground hover:border-primary hover:bg-secondary",
          compact
            ? "h-8 px-2.5 text-xs md:h-6 md:px-2 md:text-[10px]"
            : "h-8 px-3 text-xs md:h-7 md:px-2.5 md:text-[11px]",
        ].join(" ")}
      >
        <Plus className="size-3" />
        <span>Nguyên liệu</span>
      </button>

      {open && (
        <div
          ref={dialogRef}
          role="dialog"
          aria-label="Chọn nguyên liệu"
          onKeyDown={handlePopoverKeyDown}
          className="absolute top-full left-0 z-40 mt-1.5 flex w-64 max-w-[calc(100vw-24px)] flex-col rounded-[10px] border border-border bg-card shadow-lg"
        >
          <div className="max-h-56 overflow-y-auto overscroll-contain p-1.5">
            {orderedIngredients.length === 0 ? (
              <p className="m-0 px-2.5 py-3 text-center text-xs text-muted-foreground">
                Chưa có nguyên liệu
              </p>
            ) : (
              <div className="flex flex-col gap-0.5" role="listbox" aria-multiselectable="true">
                {orderedIngredients.map((ing) => {
                  const checked = selectedSet.has(ing.id);
                  const thumb = thumbFor(ing);
                  return (
                    <button
                      key={ing.id}
                      type="button"
                      role="option"
                      aria-selected={checked}
                      onClick={() => toggleIngredient(ing.id)}
                      className={[
                        "ui-transition flex items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 text-left text-xs",
                        checked
                          ? "bg-accent-soft font-medium text-accent-fg"
                          : "text-foreground hover:bg-secondary",
                      ].join(" ")}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        {thumb ? (
                          <img
                            src={thumb}
                            alt={ing.name}
                            width={20}
                            height={20}
                            loading="lazy"
                            className="size-5 shrink-0 rounded-[4px] object-cover"
                          />
                        ) : (
                          <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-[4px] bg-muted text-[10px] font-semibold text-muted-foreground">
                            @
                          </span>
                        )}
                        <div className="min-w-0">
                          <div className="truncate font-medium">@{ing.tag}</div>
                          {ing.name && ing.name !== ing.tag && (
                            <div className="truncate text-[10px] text-muted-foreground">
                              {ing.name}
                            </div>
                          )}
                        </div>
                      </div>
                      {checked && <Check className="size-3.5 shrink-0 text-primary" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {(onCreateIngredient || onOpenIngredients) && (
            <div className="flex flex-col gap-0.5 border-t border-border p-1.5">
              {onCreateIngredient && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onCreateIngredient();
                  }}
                  className="ui-transition flex w-full items-center justify-center gap-1.5 rounded-[7px] px-2 py-1.5 text-xs font-medium text-primary hover:bg-secondary"
                >
                  <Plus className="size-3.5" />
                  <span>Thêm nguyên liệu mới</span>
                </button>
              )}
              {onOpenIngredients && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onOpenIngredients();
                  }}
                  className="ui-transition flex w-full items-center justify-center gap-1.5 rounded-[7px] px-2 py-1.5 text-xs font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
                >
                  <FolderPlus className="size-3.5" />
                  <span>Quản lý nguyên liệu</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
