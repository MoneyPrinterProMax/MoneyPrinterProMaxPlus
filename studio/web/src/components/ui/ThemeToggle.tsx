import { Moon, Sun } from "lucide-react";

interface ThemeToggleProps {
  mode: "dark" | "light";
  onModeChange: (nextMode: "dark" | "light") => void;
  lightLabel: string;
  darkLabel: string;
  "aria-label"?: string;
}

export function ThemeToggle({
  mode,
  onModeChange,
  lightLabel,
  darkLabel,
  "aria-label": ariaLabel,
}: ThemeToggleProps) {
  const nextMode = mode === "dark" ? "light" : "dark";
  const label = mode === "dark" ? lightLabel : darkLabel;

  return (
    <button
      type="button"
      aria-label={ariaLabel ?? label}
      onClick={() => onModeChange(nextMode)}
      className="signage-snap inline-flex h-7 items-center gap-1 rounded-[3px] border-[1.5px] border-sign-ink bg-sign-yellow px-2 text-xs font-bold text-sign-ink hover:bg-sign-ink hover:text-sign-yellow"
    >
      {mode === "dark" ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
      <span>{label}</span>
    </button>
  );
}
