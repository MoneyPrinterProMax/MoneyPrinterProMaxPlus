import { Moon, Sun } from "lucide-react";

interface ThemeToggleProps {
  mode: "dark" | "light";
  onModeChange: (nextMode: "dark" | "light") => void;
  compact?: boolean;
  fullWidth?: boolean;
  "aria-label"?: string;
}

export function ThemeToggle({
  mode,
  onModeChange,
  compact = false,
  fullWidth = false,
  "aria-label": ariaLabel,
}: ThemeToggleProps) {
  const nextMode = mode === "dark" ? "light" : "dark";
  const label = mode === "dark" ? "Chế độ sáng" : "Chế độ tối";

  return (
    <button
      type="button"
      aria-label={ariaLabel ?? label}
      title={label}
      onClick={() => onModeChange(nextMode)}
      className={[
        "ui-transition inline-flex items-center rounded-[8px] border border-border bg-secondary/70 text-[13px] font-medium text-foreground hover:bg-secondary",
        compact ? "size-8 justify-center p-0" : "h-9 gap-2 px-3",
        fullWidth ? "w-full justify-start" : "",
      ].join(" ")}
    >
      {mode === "dark" ? (
        <Sun className="size-4 shrink-0 text-muted-foreground" />
      ) : (
        <Moon className="size-4 shrink-0 text-muted-foreground" />
      )}
      {!compact && <span className="truncate">{label}</span>}
    </button>
  );
}
