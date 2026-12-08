import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { dismissToast, useToasts } from "../../shared/toastStore";

export function Toaster() {
  const items = useToasts();
  if (items.length === 0) return null;

  return (
    <section
      className="fixed bottom-4 right-4 z-50 flex max-w-sm flex-col gap-2"
      aria-label="Thông báo"
    >
      {items.map((item) => {
        const icon =
          item.kind === "error" ? (
            <AlertCircle className="size-4 shrink-0 text-destructive" />
          ) : item.kind === "success" ? (
            <CheckCircle2 className="size-4 shrink-0 text-success" />
          ) : (
            <Info className="size-4 shrink-0 text-accent-fg" />
          );
        return (
          <div
            key={item.id}
            role={item.kind === "error" ? "alert" : "status"}
            aria-live={item.kind === "error" ? "assertive" : "polite"}
            className="flex items-start justify-between gap-2.5 rounded-[10px] border border-border-strong bg-popover px-3.5 py-2.5 text-[13px] text-popover-foreground shadow-[0_12px_32px_rgba(0,0,0,0.3)]"
          >
            <div className="flex min-w-0 items-start gap-2 pt-0.5">
              {icon}
              <span className="break-words leading-snug">{item.message}</span>
            </div>
            <button
              type="button"
              aria-label="Đóng"
              onClick={() => dismissToast(item.id)}
              className="shrink-0 rounded-[6px] p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        );
      })}
    </section>
  );
}
