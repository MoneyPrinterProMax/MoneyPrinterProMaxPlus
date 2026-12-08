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
  sm: "w-[400px]",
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
      className={`signage-dialog ${WIDTH_CLASS[size]}`}
    >
      <div className="flex flex-col">
        <header className="flex items-center justify-between gap-3 border-b-2 border-sign-ink bg-sign-yellow px-3.5 py-2.5 text-sign-ink">
          <div className="min-w-0">
            <h2 id={titleId} className="m-0 truncate text-sm font-extrabold">
              {title}
            </h2>
            {subtitle && <p className="m-0 truncate text-xs opacity-80">{subtitle}</p>}
          </div>
          {showClose && onClose && (
            <button
              type="button"
              aria-label={closeLabel}
              onClick={onClose}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-[3px] border border-sign-ink bg-sign-ink text-sign-yellow hover:opacity-90"
            >
              <X className="size-4" />
            </button>
          )}
        </header>
        <div className="max-h-[75vh] overflow-y-auto p-3.5">{children}</div>
        {footer && (
          <footer className="flex items-center justify-end gap-2 border-t border-border bg-muted px-3.5 py-2.5">
            {footer}
          </footer>
        )}
      </div>
    </dialog>
  );
}
