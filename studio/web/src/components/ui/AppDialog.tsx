import { X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";

interface AppDialogProps {
  open: boolean;
  title: ReactNode;
  subtitle?: ReactNode;
  footer?: ReactNode;
  onClose?: () => void;
  size?: "sm" | "md" | "lg";
  showClose?: boolean;
  closeLabel?: string;
  children?: ReactNode;
}

const WIDTH_CLASS: Record<"sm" | "md" | "lg", string> = {
  sm: "w-[420px]",
  md: "w-[560px]",
  lg: "w-[760px]",
};

export function AppDialog({
  open,
  title,
  subtitle,
  footer,
  onClose,
  size = "md",
  showClose = true,
  closeLabel = "Đóng",
  children,
}: AppDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose?.();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          onClose?.();
        }
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          onClose?.();
        }
      }}
      className={`studio-dialog ${WIDTH_CLASS[size]}`}
    >
      <div className="flex flex-col">
        <header className="flex items-center justify-between gap-3 border-b border-border bg-card px-5 py-4 text-card-foreground">
          <div className="min-w-0">
            <h2 id={titleId} className="m-0 truncate text-[15px] font-semibold">
              {title}
            </h2>
            {subtitle && (
              <p className="m-0 mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</p>
            )}
          </div>
          {showClose && onClose && (
            <button
              type="button"
              aria-label={closeLabel}
              onClick={onClose}
              className="ui-transition inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          )}
        </header>
        <div className="max-h-[75vh] overflow-y-auto overscroll-contain p-5">{children}</div>
        {footer && (
          <footer className="flex items-center justify-end gap-2 border-t border-border bg-muted px-5 py-3.5">
            {footer}
          </footer>
        )}
      </div>
    </dialog>
  );
}
