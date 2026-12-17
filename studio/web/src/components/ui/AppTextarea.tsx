import { type ReactNode, useId } from "react";

interface AppTextareaProps {
  id?: string;
  name?: string;
  autoComplete?: string;
  label?: string;
  labelAction?: ReactNode;
  error?: string;
  required?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  rows?: number;
  placeholder?: string;
  value?: string;
  fullWidth?: boolean;
  "aria-label"?: string;
  onChange?: (next: string) => void;
  className?: string;
  textareaClassName?: string;
}

export function AppTextarea({
  id,
  name,
  autoComplete = "off",
  label,
  labelAction,
  error,
  required = false,
  disabled = false,
  readOnly = false,
  rows = 3,
  placeholder,
  value = "",
  fullWidth = true,
  "aria-label": ariaLabel,
  onChange,
  className = "",
  textareaClassName = "",
}: AppTextareaProps) {
  const generatedId = useId();
  const errorId = useId();
  const textareaId = id ?? generatedId;

  return (
    <div
      className={[
        "flex min-w-0 flex-col gap-[var(--sp-label)]",
        fullWidth ? "w-full" : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {(label || labelAction) && (
        <div className="flex items-center justify-between gap-2">
          {label ? (
            <label
              htmlFor={textareaId}
              className="text-label font-medium leading-tight text-muted-foreground"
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
      <textarea
        id={textareaId}
        name={name}
        autoComplete={autoComplete}
        rows={rows}
        disabled={disabled}
        readOnly={readOnly}
        required={required}
        placeholder={placeholder}
        value={value}
        aria-label={label ? undefined : ariaLabel}
        aria-invalid={Boolean(error) || undefined}
        aria-describedby={error ? errorId : undefined}
        onChange={(event) => onChange?.(event.target.value)}
        className={[
          "ui-transition w-full resize-y rounded-ctrl border p-2.5 text-field leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus:outline-none disabled:opacity-45",
          readOnly
            ? "border-border bg-muted/60"
            : error
              ? "border-destructive bg-input-bg"
              : "border-input bg-input-bg hover:border-input-hover",
          textareaClassName,
        ]
          .filter(Boolean)
          .join(" ")}
      />
      {error && (
        <p id={errorId} role="alert" className="m-0 text-label font-medium text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
