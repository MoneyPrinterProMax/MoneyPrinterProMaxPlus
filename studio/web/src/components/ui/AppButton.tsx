import { Loader2 } from "lucide-react";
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
  download?: string | boolean;
  type?: "button" | "submit" | "reset";
  title?: string;
  "aria-label"?: string;
  onClick?: () => void;
  className?: string;
  children?: ReactNode;
}

const VARIANT_CLASSES: Record<AppButtonVariant, string> = {
  primary: "border border-transparent bg-primary text-primary-foreground hover:bg-primary-hover",
  secondary: "border border-border bg-secondary text-secondary-foreground hover:bg-secondary-hover",
  outline: "border border-border-strong bg-transparent text-foreground hover:bg-secondary",
  ghost:
    "border border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground",
  danger:
    "border border-transparent bg-destructive text-destructive-foreground hover:bg-destructive-hover",
};

const SIZE_CLASSES: Record<AppButtonSize, string> = {
  sm: "h-9 px-3 text-xs rounded-[7px] md:h-7 md:px-2.5 md:rounded-[6px]",
  md: "h-10 px-3.5 text-xs rounded-[8px] md:h-8 md:px-3 md:rounded-[7px]",
  lg: "h-11 px-4 text-[13px] rounded-[8px] md:h-9 md:px-3.5",
};

const ICON_ONLY_SIZE_CLASSES: Record<AppButtonSize, string> = {
  sm: "size-9 p-0 text-xs rounded-[7px] md:size-7 md:rounded-[6px]",
  md: "size-10 p-0 text-xs rounded-[8px] md:size-8 md:rounded-[7px]",
  lg: "size-11 p-0 text-[13px] rounded-[8px] md:size-9",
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
  download,
  type = "button",
  title,
  "aria-label": ariaLabel,
  onClick,
  className = "",
  children,
}: AppButtonProps) {
  const isDisabled = disabled || loading;
  const content = children ?? label;
  const hasLabel = content !== undefined && content !== null && content !== false && content !== "";
  const leadingIcon = loading ? <Loader2 className="size-3.5 animate-spin" /> : iconLeft;
  const classes = [
    "ui-transition inline-flex items-center justify-center gap-1.5 font-medium leading-none whitespace-nowrap select-none",
    VARIANT_CLASSES[variant],
    hasLabel ? SIZE_CLASSES[size] : ICON_ONLY_SIZE_CLASSES[size],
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
        download={download}
        aria-label={ariaLabel}
        title={title}
        className={classes}
      >
        {leadingIcon}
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
      {leadingIcon}
      {content}
      {iconRight}
    </button>
  );
}
