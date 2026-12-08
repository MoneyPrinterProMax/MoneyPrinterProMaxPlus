import { useId } from "react";

interface AppToggleProps {
  checked: boolean;
  onChange?: (next: boolean) => void;
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  label?: string;
  "aria-label"?: string;
}

const TRACK_SIZE: Record<"sm" | "md" | "lg", string> = {
  sm: "h-4 w-7",
  md: "h-5 w-9",
  lg: "h-6 w-11",
};

const THUMB_SIZE: Record<"sm" | "md" | "lg", { off: string; on: string }> = {
  sm: { off: "size-2.5 translate-x-0.5", on: "size-2.5 translate-x-3.5" },
  md: { off: "size-3.5 translate-x-0.5", on: "size-3.5 translate-x-4.5" },
  lg: { off: "size-4 translate-x-0.5", on: "size-4 translate-x-5.5" },
};

export function AppToggle({
  checked,
  onChange,
  size = "md",
  disabled = false,
  label,
  "aria-label": ariaLabel,
}: AppToggleProps) {
  const id = useId();
  const thumb = THUMB_SIZE[size];

  return (
    <div className="inline-flex items-center gap-2">
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel ?? label}
        disabled={disabled}
        onClick={() => onChange?.(!checked)}
        className={[
          "signage-snap relative inline-flex shrink-0 items-center rounded-[3px] border-[1.5px] border-border-strong",
          TRACK_SIZE[size],
          checked ? "bg-sign-yellow" : "bg-secondary",
          disabled ? "opacity-45 cursor-not-allowed" : "",
        ].join(" ")}
      >
        <span
          aria-hidden="true"
          className={[
            "signage-snap inline-block rounded-[2px]",
            checked ? `${thumb.on} bg-sign-ink` : `${thumb.off} bg-foreground`,
          ].join(" ")}
        />
      </button>
      {label && (
        <label
          htmlFor={id}
          className="cursor-pointer select-none text-xs font-bold text-foreground"
        >
          {label}
        </label>
      )}
    </div>
  );
}
