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
  md: { off: "size-3.5 translate-x-0.5", on: "size-3.5 translate-x-[18px]" },
  lg: { off: "size-4 translate-x-0.5", on: "size-4 translate-x-6" },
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
    <div className="inline-flex items-center gap-2.5">
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel ?? label}
        disabled={disabled}
        onClick={() => onChange?.(!checked)}
        className={[
          "ui-transition relative inline-flex shrink-0 items-center rounded-full border border-transparent",
          TRACK_SIZE[size],
          checked ? "bg-primary" : "bg-switch-off",
          disabled ? "opacity-45 cursor-not-allowed" : "",
        ].join(" ")}
      >
        <span
          aria-hidden="true"
          className={[
            "ui-transition inline-block rounded-full bg-white",
            checked ? thumb.on : thumb.off,
          ].join(" ")}
        />
      </button>
      {label && (
        <label
          htmlFor={id}
          className="cursor-pointer select-none text-[13px] font-medium text-foreground"
        >
          {label}
        </label>
      )}
    </div>
  );
}
