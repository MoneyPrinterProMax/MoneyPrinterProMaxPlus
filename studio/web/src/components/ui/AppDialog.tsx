import { X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";

interface AppDialogProps {
  open: boolean;
  title: ReactNode;
  subtitle?: ReactNode;
  footer?: ReactNode;
  onClose?: () => void;
  onOpenChange?: (open: boolean) => void;
  size?: "sm" | "md" | "lg" | "xl";
  showClose?: boolean;
  closeLabel?: string;
  fullscreen?: boolean;
  children?: ReactNode;
}

const WIDTH_CLASS: Record<"sm" | "md" | "lg" | "xl", string> = {
  sm: "w-[420px]",
  md: "w-[560px]",
  lg: "w-[760px]",
  xl: "w-[960px]",
};

export function AppDialog({
  open,
  title,
  subtitle,
  footer,
  onClose,
  onOpenChange,
  size = "md",
  showClose = true,
  closeLabel = "Đóng",
  fullscreen = false,
  children,
}: AppDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  function requestClose() {
    onClose?.();
    onOpenChange?.(false);
  }

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) {
      if (typeof el.showModal === "function") {
        el.showModal();
      } else {
        el.setAttribute("open", "");
      }
    } else if (!open && el.open) {
      if (typeof el.close === "function") {
        el.close();
      } else {
        el.removeAttribute("open");
      }
    }
  }, [open]);

  const canClose = Boolean(onClose || onOpenChange);

  return (
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        requestClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          requestClose();
        }
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          requestClose();
        }
      }}
      className={["studio-dialog", WIDTH_CLASS[size], fullscreen ? "studio-dialog-fullscreen" : ""]
        .filter(Boolean)
        .join(" ")}
    >
      <div className={fullscreen ? "flex h-full flex-col md:h-auto" : "flex flex-col"}>
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-card px-[var(--sp-dialog)] py-3 text-card-foreground">
          <div className="min-w-0">
            <h2 id={titleId} className="m-0 truncate text-page font-semibold tracking-[-0.01em]">
              {title}
            </h2>
            {subtitle && (
              <p className="m-0 mt-0.5 truncate text-label text-muted-foreground">{subtitle}</p>
            )}
          </div>
          {showClose && canClose && (
            <button
              type="button"
              aria-label={closeLabel}
              onClick={requestClose}
              className="ui-transition inline-flex size-[var(--ctrl-md-h)] shrink-0 items-center justify-center rounded-ctrl text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          )}
        </header>
        <div
          className={[
            "overflow-y-auto overscroll-contain p-[var(--sp-dialog)]",
            fullscreen ? "min-h-0 flex-1 md:max-h-[75vh]" : "max-h-[78dvh] md:max-h-[75vh]",
          ].join(" ")}
        >
          {children}
        </div>
        {footer && (
          <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-muted px-[var(--sp-dialog)] py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:pb-3">
            {footer}
          </footer>
        )}
      </div>
    </dialog>
  );
}
