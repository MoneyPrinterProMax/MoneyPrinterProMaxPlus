import { X } from "lucide-react";
import { dismissToast, useToasts } from "../../shared/toastStore";

export function Toaster() {
  const items = useToasts();
  if (items.length === 0) return null;

  return (
    <section
      className="fixed bottom-4 right-4 z-50 flex max-w-sm flex-col gap-2"
      aria-label="Notifications"
    >
      {items.map((item) => {
        const borderClass =
          item.kind === "error"
            ? "border-destructive bg-card text-foreground"
            : item.kind === "success"
              ? "border-success bg-card text-foreground"
              : "border-sign-yellow bg-card text-foreground";
        const tagClass =
          item.kind === "error"
            ? "bg-destructive text-destructive-foreground"
            : item.kind === "success"
              ? "bg-success text-success-foreground"
              : "bg-sign-yellow text-sign-ink";
        return (
          <div
            key={item.id}
            role={item.kind === "error" ? "alert" : "status"}
            aria-live={item.kind === "error" ? "assertive" : "polite"}
            className={`flex items-start justify-between gap-2 rounded-[4px] border-2 px-3 py-2 text-xs ${borderClass}`}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={`shrink-0 rounded-[2px] px-1.5 py-0.5 text-[10px] font-bold uppercase ${tagClass}`}
              >
                {item.kind}
              </span>
              <span className="break-words font-medium">{item.message}</span>
            </div>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => dismissToast(item.id)}
              className="shrink-0 rounded-[2px] p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        );
      })}
    </section>
  );
}
