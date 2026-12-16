import { Eye, EyeOff } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

interface AppInputProps {
  variant?: "default" | "bare";
  type?: "text" | "password" | "search" | "number" | "url";
  name?: string;
  autoComplete?: string;
  label?: string;
  labelAction?: ReactNode;
  error?: string;
  required?: boolean;
  disabled?: boolean;
  revealToggleLabel?: { show: string; hide: string };
  iconLeft?: ReactNode;
  iconRight?: ReactNode;
  fullWidth?: boolean;
  value?: string;
  placeholder?: string;
  min?: number;
  max?: number;
  step?: number;
  onChange?: (next: string) => void;
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  className?: string;
}

export function AppInput({
  variant = "default",
  type = "text",
  name,
  autoComplete,
  label,
  labelAction,
  error,
  required = false,
  disabled = false,
  revealToggleLabel = { show: "Hiện", hide: "Ẩn" },
  iconLeft,
  iconRight,
  fullWidth = true,
  value = "",
  placeholder,
  min,
  max,
  step,
  onChange,
  onKeyDown,
  className = "",
}: AppInputProps) {
  const inputId = useId();
  const errorId = useId();
  const [revealed, setRevealed] = useState(false);

  const isPassword = type === "password";
  const effectiveType = isPassword && revealed ? "text" : type;

  return (
    <div
      className={fullWidth ? "flex w-full flex-col gap-1 min-w-0" : "flex flex-col gap-1 min-w-0"}
    >
      {(label || labelAction) && (
        <div className="flex items-center justify-between gap-2">
          {label ? (
            <label
              htmlFor={inputId}
              className="text-xs font-medium leading-tight text-muted-foreground"
            >
              {label}
              {required && <span className="ml-0.5 text-destructive">*</span>}
            </label>
          ) : (
            <span />
          )}
          {labelAction}
        </div>
      )}
      <div
        className={[
          "ui-transition flex h-10 items-center gap-2 rounded-[8px] px-2.5 text-base md:h-8 md:rounded-[7px] md:text-xs",
          variant === "bare"
            ? "bg-transparent border-0 px-0"
            : "border border-input bg-input-bg text-foreground hover:border-input-hover focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30",
          error ? "border-destructive" : "",
          disabled ? "opacity-45" : "",
          className,
        ]
          .filter(Boolean)
          .join(" ")}
      >
        {iconLeft && <span className="shrink-0 text-muted-foreground">{iconLeft}</span>}
        <input
          id={inputId}
          name={name}
          type={effectiveType}
          autoComplete={autoComplete ?? (isPassword ? "current-password" : "off")}
          value={value}
          disabled={disabled}
          required={required}
          placeholder={placeholder}
          min={min}
          max={max}
          step={step}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => onChange?.(event.target.value)}
          onKeyDown={onKeyDown}
          className={[
            "min-w-0 flex-1 bg-transparent text-base text-foreground placeholder:text-muted-foreground focus:outline-none md:text-xs",
            type === "number" ? "tabular-nums" : "",
          ]
            .filter(Boolean)
            .join(" ")}
        />
        {isPassword && (
          <button
            type="button"
            disabled={disabled}
            aria-pressed={revealed}
            aria-label={revealed ? revealToggleLabel.hide : revealToggleLabel.show}
            onClick={() => setRevealed((prev) => !prev)}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-secondary hover:text-foreground md:size-6"
          >
            {revealed ? (
              <EyeOff className="size-4 md:size-3.5" />
            ) : (
              <Eye className="size-4 md:size-3.5" />
            )}
          </button>
        )}
        {iconRight && <span className="shrink-0 text-muted-foreground">{iconRight}</span>}
      </div>
      {error && (
        <p id={errorId} role="alert" className="m-0 text-xs font-medium text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
