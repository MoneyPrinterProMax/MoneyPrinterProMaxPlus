import type { ReactNode } from "react";

type AppButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";
type AppButtonSize = "sm" | "md" | "lg";

interface AppButtonProps {
  variant?: AppButtonVariant;
  size?: AppButtonSize;
  iconLeft?: ReactNode;
  iconRight?: ReactNode;
  loading?: boolean;
  disabled?: boolean;
  fullWidth?: boolean;
  label?: ReactNode;
  href?: string;
  target?: string;
  rel?: string;
  type?: "button" | "submit" | "reset";
  title?: string;
  "aria-label"?: string;
  onClick?: () => void;
  className?: string;
  children?: ReactNode;
}

const VARIANT_CLASSES: Record<AppButtonVariant, string> = {
  primary: "border border-primary bg-primary text-primary-foreground hover:opacity-90",
  secondary:
    "border border-border bg-secondary text-secondary-foreground hover:border-border-strong hover:bg-accent hover:text-accent-foreground",
  outline:
    "border-[1.5px] border-border-strong bg-card text-foreground hover:bg-accent hover:text-accent-foreground",
  ghost:
    "border border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground",
  danger: "border border-destructive bg-destructive text-destructive-foreground hover:opacity-90",
};

const SIZE_CLASSES: Record<AppButtonSize, string> = {
  sm: "h-7 px-2.5 text-xs",
  md: "h-8 px-3 text-xs",
  lg: "h-9 px-4 text-[13px]",
};

export function AppButton({
  variant = "secondary",
  size = "md",
  iconLeft,
  iconRight,
  loading = false,
  disabled = false,
  fullWidth = false,
  label,
  href,
  target,
  rel,
  type = "button",
  title,
  "aria-label": ariaLabel,
  onClick,
  className = "",
  children,
}: AppButtonProps) {
  const isDisabled = disabled || loading;
  const content = children ?? label;
  const classes = [
    "signage-snap inline-flex items-center justify-center gap-1.5 rounded-[3px] font-bold leading-none whitespace-nowrap select-none",
    VARIANT_CLASSES[variant],
    SIZE_CLASSES[size],
    fullWidth ? "w-full" : "",
    isDisabled ? "opacity-45 cursor-not-allowed pointer-events-none" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  if (href) {
    return (
      <a
        href={href}
        target={target}
        rel={rel ?? (target === "_blank" ? "noopener noreferrer" : undefined)}
        aria-label={ariaLabel}
        title={title}
        className={classes}
      >
        {iconLeft}
        {content}
        {iconRight}
      </a>
    );
  }

  return (
    <button
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      aria-label={ariaLabel}
      title={title}
      onClick={onClick}
      className={classes}
    >
      {loading ? (
        <span
          aria-hidden="true"
          className="inline-block size-3 animate-spin rounded-full border-2 border-current border-t-transparent"
        />
      ) : (
        iconLeft
      )}
      {content}
      {iconRight}
    </button>
  );
}
